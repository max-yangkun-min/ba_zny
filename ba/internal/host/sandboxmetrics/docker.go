// Package sandboxmetrics reads container counters without executing commands or
// touching container lifecycle. One collector is shared by every console viewer.
package sandboxmetrics

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

type Sample struct {
	LimitKnown bool      `json:"memory_limit_known"`
	ID         string    `json:"id"`
	State      string    `json:"state"`
	SampledAt  time.Time `json:"sampled_at"`
	CPU        *float64  `json:"cpu_cores"`
	Memory     *uint64   `json:"memory_bytes"`
	Limit      *uint64   `json:"memory_limit_bytes"`
	Read       *float64  `json:"read_bytes_s"`
	Write      *float64  `json:"write_bytes_s"`
	Stale      bool      `json:"stale"`
	Sessions   int       `json:"sessions"`
}
type Container struct {
	ID         string
	UserID     string
	SessionID  string
	Persistent bool
	Sample     Sample
}
type counters struct {
	limit            *uint64
	limitKnown       bool
	inspected        time.Time
	cpu, read, write uint64
	at               time.Time
}
type Client struct {
	http          *http.Client
	base          string
	workspace     string
	hostWorkspace string
	node          string
	previous      map[string]counters
}

func Opaque(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:12])
}

func New(node, workspace string) (*Client, error) {
	endpoint := os.Getenv("DOCKER_HOST")
	if endpoint == "" {
		endpoint = "unix:///var/run/docker.sock"
	}
	u, err := url.Parse(endpoint)
	if err != nil {
		return nil, err
	}
	tr := &http.Transport{MaxIdleConns: 16, MaxIdleConnsPerHost: 8, IdleConnTimeout: 30 * time.Second}
	base := "http://docker"
	switch u.Scheme {
	case "unix":
		tr.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", u.Path)
		}
	case "tcp", "http", "https":
		scheme := "http"
		if u.Scheme == "https" || os.Getenv("DOCKER_TLS_VERIFY") != "" {
			scheme = "https"
		}
		base = scheme + "://" + u.Host
		if scheme == "https" {
			dir := os.Getenv("DOCKER_CERT_PATH")
			if dir == "" {
				home, _ := os.UserHomeDir()
				dir = filepath.Join(home, ".docker")
			}
			ca, e := os.ReadFile(filepath.Join(dir, "ca.pem"))
			if e != nil {
				return nil, e
			}
			roots := x509.NewCertPool()
			if !roots.AppendCertsFromPEM(ca) {
				return nil, errors.New("invalid Docker CA")
			}
			cert, e := tls.LoadX509KeyPair(filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem"))
			if e != nil {
				return nil, e
			}
			tr.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots, Certificates: []tls.Certificate{cert}}
		}
	default:
		return nil, fmt.Errorf("unsupported Docker transport %q", u.Scheme)
	}
	return &Client{http: &http.Client{Transport: tr}, base: base, node: node, workspace: workspace, previous: map[string]counters{}}, nil
}
func (c *Client) Close() { c.http.CloseIdleConnections() }
func (c *Client) get(ctx context.Context, path string, out any) error {
	timeout := time.Second
	if strings.HasPrefix(path, "/containers/json?") {
		timeout = 3 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, e := http.NewRequestWithContext(ctx, http.MethodGet, c.base+path, nil)
	if e != nil {
		return e
	}
	resp, e := c.http.Do(req)
	if e != nil {
		return e
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("Docker status %d", resp.StatusCode)
	}
	return json.NewDecoder(io.LimitReader(resp.Body, 8<<20)).Decode(out)
}

type dockerContainer struct {
	ID     string `json:"Id"`
	State  string
	Labels map[string]string
	Mounts []struct{ Source, Destination string }
}
type stats struct {
	Read time.Time
	CPU  struct {
		Usage struct {
			Total uint64 `json:"total_usage"`
		} `json:"cpu_usage"`
	} `json:"cpu_stats"`
	Memory struct {
		Usage uint64
		Limit uint64
		Stats map[string]uint64
	} `json:"memory_stats"`
	Block struct {
		Entries []struct {
			Op    string
			Value uint64
		} `json:"io_service_bytes_recursive"`
	} `json:"blkio_stats"`
}

// Collect is called by exactly one worker. Only containers carrying our node
// label or an exact deployment mount are read: Docker may host other deployments.
func (c *Client) Collect(ctx context.Context) ([]Container, error) {
	filter, _ := json.Marshal(map[string][]string{"label": {"blade.sandbox_type"}})
	var list []dockerContainer
	if e := c.get(ctx, "/containers/json?all=1&filters="+url.QueryEscape(string(filter)), &list); e != nil {
		return nil, e
	}
	// Legacy persistent sandboxes have no node label. Their exact deployment
	// mount and user label establish ownership without modifying containers.
	if c.hostWorkspace == "" && c.workspace != "" {
		c.resolveWorkspace(ctx)
	}
	owned := list[:0]
	for _, item := range list {
		if item.Labels["blade.deploy"] == "true" {
			continue
		}
		node := item.Labels["blade.host_id"]
		if node == c.node || (node == "" && c.ownsLegacy(item)) {
			owned = append(owned, item)
		}
	}
	list = owned
	result := make([]Container, len(list))
	next := make([]counters, len(list))
	sem := make(chan struct{}, 8)
	var wg sync.WaitGroup
	for i, item := range list {
		if item.Labels["blade.deploy"] == "true" {
			continue
		}
		result[i] = Container{ID: item.ID, UserID: item.Labels["blade.user_id"], SessionID: item.Labels["blade.session_id"], Persistent: item.Labels["blade.persistent"] == "true", Sample: Sample{ID: Opaque(item.ID), State: item.State, Stale: true}}
		if item.State != "running" {
			continue
		}
		select {
		case sem <- struct{}{}:
		case <-ctx.Done():
			continue
		}
		wg.Add(1)
		go func(i int, item dockerContainer) {
			defer wg.Done()
			defer func() { <-sem }()
			var st stats
			if c.get(ctx, "/containers/"+url.PathEscape(item.ID)+"/stats?stream=false&one-shot=true", &st) != nil {
				return
			}
			now := st.Read
			if now.IsZero() {
				now = time.Now().UTC()
			}
			cur := counters{cpu: st.CPU.Usage.Total, at: now}
			for _, b := range st.Block.Entries {
				switch strings.ToLower(b.Op) {
				case "read":
					cur.read += b.Value
				case "write":
					cur.write += b.Value
				}
			}
			sample := &result[i].Sample
			sample.SampledAt = now
			sample.Stale = false
			mem := st.Memory.Usage
			cache := st.Memory.Stats["inactive_file"]
			if v, ok := st.Memory.Stats["total_inactive_file"]; ok {
				cache = v
			}
			if cache < mem {
				mem -= cache
			}
			sample.Memory = &mem
			prev, ok := c.previous[item.ID]
			cur.limit, cur.limitKnown, cur.inspected = prev.limit, prev.limitKnown, prev.inspected
			if !prev.limitKnown || now.Sub(prev.inspected) > time.Minute {
				var inspect struct{ HostConfig struct{ Memory uint64 } }
				if c.get(ctx, "/containers/"+url.PathEscape(item.ID)+"/json", &inspect) == nil {
					cur.limitKnown = true
					cur.inspected = now
					cur.limit = nil
					if inspect.HostConfig.Memory > 0 {
						limit := inspect.HostConfig.Memory
						cur.limit = &limit
					}
				}
			}
			sample.Limit = cur.limit
			sample.LimitKnown = cur.limitKnown
			dt := now.Sub(prev.at).Seconds()
			if ok && dt > 0 && cur.cpu >= prev.cpu {
				v := float64(cur.cpu-prev.cpu) / 1e9 / dt
				sample.CPU = &v
			}
			if ok && dt > 0 && len(st.Block.Entries) > 0 && cur.read >= prev.read && cur.write >= prev.write {
				r := float64(cur.read-prev.read) / dt
				w := float64(cur.write-prev.write) / dt
				sample.Read = &r
				sample.Write = &w
			}
			next[i] = cur
		}(i, item)
	}
	wg.Wait()
	previous := map[string]counters{}
	out := []Container{}
	for i, v := range result {
		if v.ID == "" {
			continue
		}
		out = append(out, v)
		if !next[i].at.IsZero() {
			previous[v.ID] = next[i]
		} else if p, ok := c.previous[v.ID]; ok {
			previous[v.ID] = p
		}
	}
	c.previous = previous
	return out, nil
}

// Resolve Docker host paths using the running BA container's bind mounts.
// Outside a container the configured workspace is already a host path.
func (c *Client) resolveWorkspace(ctx context.Context) {
	workspace, err := filepath.Abs(c.workspace)
	if err != nil {
		return
	}
	if _, err := os.Stat("/.dockerenv"); os.IsNotExist(err) {
		c.hostWorkspace = workspace
		return
	}
	id := os.Getenv("HOSTNAME")
	hexID := regexp.MustCompile(`^[a-f0-9]{12,64}$`)
	if !hexID.MatchString(id) {
		id = ""
		data, _ := os.ReadFile("/proc/self/cgroup")
		id = regexp.MustCompile(`[a-f0-9]{64}`).FindString(string(data))
		if id == "" {
			data, _ = os.ReadFile("/proc/self/mountinfo")
			match := regexp.MustCompile(`/containers/([a-f0-9]{64})/`).FindStringSubmatch(string(data))
			if len(match) == 2 {
				id = match[1]
			}
		}
	}
	if id == "" {
		return
	}
	c.resolveContainerWorkspace(ctx, id, workspace)
}

func (c *Client) resolveContainerWorkspace(ctx context.Context, id, workspace string) {
	// Inspect uses an object for State; the list endpoint uses a string.
	// Decode only the mounts needed here, never the list response structure.
	var self struct {
		Mounts []struct{ Source, Destination string }
	}
	if c.get(ctx, "/containers/"+id+"/json", &self) != nil {
		return
	}
	longest := 0
	for _, m := range self.Mounts {
		dest := filepath.Clean(m.Destination)
		rel, err := filepath.Rel(dest, workspace)
		if err == nil && rel != ".." && !strings.HasPrefix(rel, "../") && len(dest) > longest {
			c.hostWorkspace = filepath.Join(m.Source, rel)
			longest = len(dest)
		}
	}
}
func (c *Client) ownsLegacy(item dockerContainer) bool {
	if c.hostWorkspace == "" || item.Labels["blade.persistent"] != "true" || item.Labels["blade.user_id"] == "" {
		return false
	}
	for _, m := range item.Mounts {
		if filepath.Clean(m.Source) == filepath.Join(c.hostWorkspace, ".builtin-skills") && m.Destination == "/root/.agents/skills" {
			return true
		}
	}
	return false
}
