package server

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/pluginhost"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"time"
)

type hostedExport struct {
	desired pluginhost.Desired
	archive string
}
type pluginHostGateway struct {
	store    *sessionmcp.Store
	config   *pluginconfig.Store
	token    string
	hostURL  string
	client   *http.Client
	mu       sync.Mutex
	exports  map[string]hostedExport
	archives map[string]hostedExport
}

func newPluginHostGateway(store *sessionmcp.Store, config *pluginconfig.Store) *pluginHostGateway {
	h := &pluginHostGateway{hostURL: pluginhost.HostAddress, store: store, config: config, client: &http.Client{Timeout: 2 * time.Second}, exports: map[string]hostedExport{}, archives: map[string]hostedExport{}}
	if raw, err := os.ReadFile(filepath.Join(pluginconfig.ControlDir, "host.token")); err == nil {
		h.token = base64.RawURLEncoding.EncodeToString(raw)
		exportRoot := filepath.Join(store.Workspace, ".plugin-host-export")
		if entries, e := os.ReadDir(exportRoot); e == nil {
			for _, entry := range entries {
				if !entry.IsDir() {
					_ = os.Remove(filepath.Join(exportRoot, entry.Name()))
				}
			}
		}
	}
	return h
}
func (h *pluginHostGateway) notify() {
	if h.token == "" {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		r, _ := http.NewRequestWithContext(ctx, "POST", h.hostURL+"/notify", nil)
		r.Header.Set("Authorization", "Bearer "+h.token)
		resp, err := h.client.Do(r)
		if err == nil {
			resp.Body.Close()
		}
	}()
}
func (h *pluginHostGateway) desired(ctx context.Context) ([]pluginhost.Desired, error) {
	rows, err := h.store.DB.QueryContext(ctx, `SELECT p.org_id,p.plugin_id,p.digest,p.package_root FROM plugin_installation p JOIN users u ON u.id=p.owner_id AND u.org_id=p.org_id WHERE p.org_id<>'' ORDER BY p.org_id,p.plugin_id,p.owner_id`)
	if err != nil {
		return nil, err
	}
	type installation struct {
		org, plugin, digest string
		root                *string
	}
	items := []installation{}
	for rows.Next() {
		var i installation
		if err = rows.Scan(&i.org, &i.plugin, &i.digest, &i.root); err != nil {
			break
		}
		items = append(items, i)
	}
	if err == nil {
		err = rows.Err()
	}
	rows.Close()
	if err != nil {
		return nil, err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	next := map[string]hostedExport{}
	conflicts := map[string]bool{}
	digests := map[string]string{}
	for _, item := range items {
		key := pluginhost.Key(item.org, item.plugin)
		if previous, exists := digests[key]; exists && previous != item.digest {
			conflicts[key] = true
		}
		digests[key] = item.digest
		if conflicts[key] || item.root == nil {
			continue
		}
		// Members share one process. Keep checking all digests, but only load
		// the first valid package and global config for this organization.
		if _, ready := next[key]; ready {
			continue
		}
		pkg, e := sessionmcp.LoadPackage(*item.root, item.plugin)
		if e != nil {
			continue
		}
		servers := map[string]sessionmcp.ServerDefinition{}
		for name, def := range pkg.Servers {
			if def.Hosted != nil {
				servers[name] = def
			}
		}
		if len(servers) == 0 {
			continue
		}
		if h.config == nil {
			continue
		}
		contract, e := pluginconfig.LoadContract(*item.root)
		if e != nil {
			continue
		}
		env, revision, e := h.config.LoadGlobalConfig(ctx, pluginconfig.Identity{OrgID: item.org, UserID: "plugin-host"}, item.plugin, contract)
		if e != nil {
			continue
		}
		// Session/account caches are copies of the same immutable Hub package.
		// A new cache path or file timestamp must not restart its shared process.
		cacheKey := item.plugin + "\x00" + item.digest
		cached, exists := h.archives[cacheKey]
		if !exists {
			exportRoot := filepath.Join(h.store.Workspace, ".plugin-host-export")
			if e = os.MkdirAll(exportRoot, 0700); e != nil {
				return nil, e
			}
			f, e := os.CreateTemp(exportRoot, "package-")
			if e != nil {
				return nil, e
			}
			hash := sha256.New()
			e = pluginhost.Archive(*item.root, io.MultiWriter(f, hash))
			info, statErr := f.Stat()
			closeErr := f.Close()
			if e != nil || statErr != nil || closeErr != nil || info.Size() > 256<<20 {
				log.Printf("plugin host package export unavailable for %s", item.plugin)
				os.Remove(f.Name())
				continue
			}
			cached = hostedExport{archive: f.Name(), desired: pluginhost.Desired{ArchiveSHA: hex.EncodeToString(hash.Sum(nil))}}
			h.archives[cacheKey] = cached
		}
		next[key] = hostedExport{pluginhost.Desired{Key: key, Plugin: item.plugin, Digest: item.digest, Revision: strconv.FormatInt(revision, 10), ArchiveSHA: cached.desired.ArchiveSHA, Environment: env, Servers: servers}, cached.archive}
	}
	out := []pluginhost.Desired{}
	for key, export := range next {
		if conflicts[key] {
			export.desired.Reason = "组织内插件版本不一致，请先统一版本"
			next[key] = export
		}
		out = append(out, export.desired)
	}
	used := map[string]bool{}
	for _, export := range next {
		used[export.archive] = true
	}
	for key, cached := range h.archives {
		if !used[cached.archive] {
			os.Remove(cached.archive)
			delete(h.archives, key)
		}
	}
	h.exports = next
	return out, nil
}
func (h *pluginHostGateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !pluginhost.Authorized(r, h.token) {
		http.Error(w, "unauthorized", 401)
		return
	}
	if r.URL.Path == "/desired" {
		desired, err := h.desired(r.Context())
		if err != nil {
			http.Error(w, "清单暂时不可用", 503)
			return
		}
		writeUserJSON(w, 200, desired)
		return
	}
	if r.Method == "GET" && len(r.URL.Path) > len("/packages/") && r.URL.Path[:len("/packages/")] == "/packages/" {
		h.mu.Lock()
		export, ok := h.exports[r.URL.Path[len("/packages/"):]]
		h.mu.Unlock()
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/x-tar")
		http.ServeFile(w, r, export.archive)
		return
	}
	http.NotFound(w, r)
}
func (h *pluginHostGateway) statuses(ctx context.Context) ([]pluginhost.Status, error) {
	if h.token == "" {
		return nil, errors.New("插件宿主暂时不可用")
	}
	r, err := http.NewRequestWithContext(ctx, "GET", h.hostURL+"/status", nil)
	if err != nil {
		return nil, err
	}
	r.Header.Set("Authorization", "Bearer "+h.token)
	resp, err := h.client.Do(r)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, errors.New("插件宿主暂时不可用")
	}
	var statuses []pluginhost.Status
	err = json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&statuses)
	return statuses, err
}
func (h *pluginHostGateway) admission(ctx context.Context, org string, a sessionmcp.Admission) sessionmcp.Admission {
	a.Status = "暂时不可用"
	key := pluginhost.Key(org, a.Plugin)
	statuses, err := h.statuses(ctx)
	if err != nil {
		return a
	}
	for _, s := range statuses {
		if s.Key != key {
			continue
		}
		if s.Digest != a.Digest || s.Revision != a.Revision {
			h.notify()
			a.Status = "正在更新"
			return a
		}
		if s.State != "ready" {
			a.Status = s.Reason
			return a
		}
		a.Status = "可用"
		a.Generation = s.Generation
		a.URL = h.hostURL + "/mcp/" + key + "/" + url.PathEscape(a.Server)
		return a
	}
	h.notify()
	a.Status = "启动中"
	return a
}
func (h *pluginHostGateway) connector(base sessionmcp.Connector) sessionmcp.Connector {
	return func(ctx context.Context, id sessionmcp.Identity, a sessionmcp.Admission) (*mcp.ClientSession, error) {
		if a.Transport != "hosted" {
			return base(ctx, id, a)
		}
		if h.config == nil || a.Generation == "" {
			return nil, sessionmcp.AdmissionError("插件暂时不可用")
		}
		client := sessionmcp.InvocationClient(id, a)
		transport := &sessionmcp.SignedTransport{Base: http.DefaultTransport, Key: h.config.Keys.Signing, Identity: id, Admission: a}
		return client.Connect(ctx, &mcp.StreamableClientTransport{Endpoint: a.URL, HTTPClient: &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("redirect blocked") }}, MaxRetries: -1}, nil)
	}
}

func hostedPackage(root, plugin string) bool {
	pkg, err := sessionmcp.LoadPackage(root, plugin)
	if err != nil {
		return false
	}
	for _, server := range pkg.Servers {
		if server.Hosted != nil {
			return true
		}
	}
	return false
}
func (h *pluginConfigHandler) hostSummary(ctx context.Context, org, plugin, root string) *pluginhost.Status {
	if !hostedPackage(root, plugin) {
		return nil
	}
	unavailable := &pluginhost.Status{State: "unavailable", Reason: "服务暂时不可用"}
	if h.host == nil {
		return unavailable
	}
	states, err := h.host.statuses(ctx)
	if err != nil {
		return unavailable
	}
	for _, state := range states {
		if state.Key == pluginhost.Key(org, plugin) {
			return &state
		}
	}
	return &pluginhost.Status{State: "starting", Reason: "启动中"}
}
