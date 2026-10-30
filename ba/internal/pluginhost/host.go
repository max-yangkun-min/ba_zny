package pluginhost

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

type instance struct {
	desired     Desired
	status      Status
	cmds        []*exec.Cmd
	exits       []chan struct{}
	verifiers   map[string]*sessionmcp.Verifier
	endpoints   map[string]string
	active      int
	next        time.Time
	fingerprint string
}
type Host struct {
	Root, Gateway, Token string
	PublicKey            ed25519.PublicKey
	client               *http.Client
	mu                   sync.Mutex
	instances            map[string]*instance
	uids                 map[string]uint32
	wake                 chan struct{}
	reconcile            sync.Mutex
}

func New(root, gateway, token string, key ed25519.PublicKey) (*Host, error) {
	if len(key) != ed25519.PublicKeySize || token == "" {
		return nil, errors.New("插件信任材料不可用")
	}
	if err := os.MkdirAll(root, 0700); err != nil {
		return nil, err
	}
	h := &Host{Root: root, Gateway: gateway, Token: token, PublicKey: key, client: &http.Client{Timeout: 30 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("redirect blocked") }}, instances: map[string]*instance{}, uids: map[string]uint32{}, wake: make(chan struct{}, 1)}
	raw, err := os.ReadFile(filepath.Join(root, "uids.json"))
	if err == nil {
		err = json.Unmarshal(raw, &h.uids)
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	return h, nil
}
func (h *Host) request(ctx context.Context, path string) (*http.Response, error) {
	r, err := http.NewRequestWithContext(ctx, "GET", h.Gateway+path, nil)
	if err != nil {
		return nil, err
	}
	r.Header.Set("Authorization", "Bearer "+h.Token)
	resp, err := h.client.Do(r)
	if err == nil && resp.StatusCode != 200 {
		resp.Body.Close()
		return nil, errors.New("插件清单暂时不可用")
	}
	return resp, err
}
func (h *Host) Notify() {
	select {
	case h.wake <- struct{}{}:
	default:
	}
}
func (h *Host) Run(ctx context.Context) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	last := time.Time{}
	for {
		if time.Since(last) >= 30*time.Second {
			h.Sync(ctx)
			last = time.Now()
		}
		select {
		case <-ctx.Done():
			h.Close()
			return
		case <-h.wake:
			h.Sync(ctx)
			last = time.Now()
		case <-ticker.C:
			h.recover(ctx)
		}
	}
}
func (h *Host) Sync(ctx context.Context) {
	h.reconcile.Lock()
	defer h.reconcile.Unlock()
	resp, err := h.request(ctx, "/desired")
	if err != nil {
		return
	}
	defer resp.Body.Close()
	var desired []Desired
	if json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&desired) != nil {
		return
	}
	current := map[string]bool{}
	for _, d := range desired {
		if len(d.Key) != 64 || strings.ContainsAny(d.Key, "/\\") || d.Plugin == "" {
			continue
		}
		current[d.Key] = true
		h.mu.Lock()
		old := h.instances[d.Key]
		same := old != nil && old.fingerprint == Fingerprint(d)
		h.mu.Unlock()
		if same {
			continue
		}
		if old != nil {
			h.stop(old)
		}
		i := &instance{desired: d, fingerprint: Fingerprint(d), status: Status{Key: d.Key, Digest: d.Digest, Revision: d.Revision, State: "starting", Reason: "启动中"}}
		h.mu.Lock()
		h.instances[d.Key] = i
		h.mu.Unlock()
		h.start(ctx, i)
	}
	h.mu.Lock()
	var removed []*instance
	for key, i := range h.instances {
		if !current[key] {
			removed = append(removed, i)
		}
	}
	h.mu.Unlock()
	for _, i := range removed {
		h.stop(i)
		h.mu.Lock()
		delete(h.instances, i.desired.Key)
		h.mu.Unlock()
	}
	h.prunePackages()
}

// Sync holds reconcile until old processes stop, including their in-flight calls.
func (h *Host) prunePackages() {
	used := map[string]bool{}
	h.mu.Lock()
	for _, i := range h.instances {
		used[i.desired.ArchiveSHA] = true
	}
	h.mu.Unlock()
	root := filepath.Join(h.Root, "packages")
	entries, err := os.ReadDir(root)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			log.Printf("plugin host package cleanup unavailable: %v", err)
		}
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		if !entry.IsDir() || len(name) != 64 || used[name] {
			continue
		}
		if _, err := hex.DecodeString(name); err != nil {
			continue
		}
		if err := os.RemoveAll(filepath.Join(root, name)); err != nil {
			log.Printf("plugin host unused package cleanup failed archive=%s: %v", name, err)
		}
	}
}
func (h *Host) uid(key string) (uint32, error) {
	if uid := h.uids[key]; uid != 0 {
		return uid, nil
	}
	uid := uint32(20000)
	for _, existing := range h.uids {
		if existing >= uid {
			uid = existing + 1
		}
	}
	h.uids[key] = uid
	raw, _ := json.Marshal(h.uids)
	file, err := os.CreateTemp(h.Root, ".uids-")
	if err != nil {
		return 0, err
	}
	defer os.Remove(file.Name())
	if err = file.Chmod(0600); err == nil {
		_, err = file.Write(raw)
	}
	if err == nil {
		err = file.Sync()
	}
	file.Close()
	if err == nil {
		err = os.Rename(file.Name(), filepath.Join(h.Root, "uids.json"))
	}
	return uid, err
}
func (h *Host) start(ctx context.Context, i *instance) {
	if err := h.launch(ctx, i); err != nil {
		h.stop(i)
		h.mu.Lock()
		i.status.State = "failed"
		i.status.Reason = "插件启动失败，请检查启动声明或共享配置"
		if err.Error() == "插件监听端口已占用" || err.Error() == "插件缺少签名中间件" || err.Error() == "组织内插件版本不一致，请先统一版本" {
			i.status.Reason = err.Error()
		}
		delay := min(30*time.Second, time.Second<<min(i.status.Restarts, 5))
		record(i)
		i.next = time.Now().Add(delay)
		h.mu.Unlock()
	}
}
func (h *Host) launch(ctx context.Context, i *instance) error {
	d := i.desired
	if d.Reason != "" {
		return errors.New(d.Reason)
	}
	uid, err := h.uid(d.Key)
	if err != nil {
		return err
	}
	packages := filepath.Join(h.Root, "packages")
	if err = os.MkdirAll(packages, 0755); err != nil {
		return err
	}
	root := filepath.Join(packages, d.ArchiveSHA)
	if len(d.ArchiveSHA) != 64 || strings.ContainsAny(d.ArchiveSHA, "/\\") {
		return errors.New("invalid archive")
	}
	if _, err = os.Stat(root); errors.Is(err, os.ErrNotExist) {
		resp, e := h.request(ctx, "/packages/"+d.Key)
		if e != nil {
			return e
		}
		e = Unpack(resp.Body, d.ArchiveSHA, root)
		resp.Body.Close()
		if e != nil {
			return e
		}
	}
	pkg, err := sessionmcp.LoadPackage(root, d.Plugin)
	if err != nil {
		return err
	}
	base := filepath.Join(h.Root, "data", d.Key)
	if err = os.MkdirAll(filepath.Dir(base), 0711); err != nil {
		return err
	}
	if err = os.Mkdir(base, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	if err = os.Chown(base, int(uid), int(uid)); err != nil {
		return err
	}
	if err = os.Chmod(h.Root, 0711); err != nil {
		return err
	}
	if err = os.Chmod(filepath.Dir(base), 0711); err != nil {
		return err
	}
	var generation [24]byte
	if _, err = rand.Read(generation[:]); err != nil {
		return err
	}
	support := filepath.Join(h.Root, "support")
	if err = os.MkdirAll(support, 0755); err != nil {
		return err
	}
	if err = os.WriteFile(filepath.Join(support, "blade_plugin_auth.py"), pythonAuth, 0444); err != nil {
		return err
	}
	var probeBytes [24]byte
	if _, err = rand.Read(probeBytes[:]); err != nil {
		return err
	}
	probe := hex.EncodeToString(probeBytes[:])
	h.mu.Lock()
	i.status.Generation = hex.EncodeToString(generation[:])
	i.verifiers = map[string]*sessionmcp.Verifier{}
	i.endpoints = map[string]string{}
	h.mu.Unlock()
	names := []string{}
	for name := range d.Servers {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		def, ok := pkg.Servers[name]
		if !ok || def.Hosted == nil {
			return errors.New("hosted declaration missing")
		}
		endpoint, _ := url.Parse(def.URL)
		listener, e := net.Listen("tcp4", "127.0.0.1:0")
		if e != nil {
			return errors.New("插件监听端口已占用")
		}
		endpoint.Host = listener.Addr().String()
		listener.Close()
		h.mu.Lock()
		i.endpoints[name] = endpoint.String()
		h.mu.Unlock()
		expand := func(v string) string {
			return strings.NewReplacer("${PLUGIN_ROOT}", root, "${PLUGIN_DATA}", base).Replace(v)
		}
		command := def.Hosted.Command
		if strings.HasPrefix(command, "./") {
			command = filepath.Join(root, command)
		}
		cwd := def.Hosted.CWD
		if cwd == "" {
			cwd = root
		} else if strings.HasPrefix(cwd, "./") {
			cwd = filepath.Join(root, cwd)
		} else {
			cwd = expand(cwd)
		}

		args := []string{}
		for _, a := range def.Hosted.Args {
			args = append(args, expand(a))
		}
		env := map[string]string{"PYTHONPATH": support, "BLADE_PLUGIN_PROBE": probe, "PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HOME": filepath.Join(base, "home"), "TMPDIR": filepath.Join(base, "tmp"), "PLUGIN_ROOT": root, "PLUGIN_DATA": base, "BLADE_PLUGIN_LISTEN": endpoint.Host, "BLADE_PLUGIN_PUBLIC_KEY": base64.RawURLEncoding.EncodeToString(h.PublicKey), "BLADE_PLUGIN_ID": d.Plugin, "BLADE_PLUGIN_SERVER": name, "BLADE_PLUGIN_GENERATION": i.status.Generation}
		for k, v := range d.Environment {
			if _, reserved := env[k]; reserved || strings.HasPrefix(k, "LD_") || k == "PYTHONPATH" {
				return errors.New("reserved environment")
			}
			env[k] = v
		}
		values := []string{}
		for k, v := range env {
			values = append(values, k+"="+v)
		}
		cmd, e := StartProcess(uid, cwd, command, args, values)
		if e != nil {
			return e
		}
		exit := make(chan struct{})
		i.cmds = append(i.cmds, cmd)
		i.exits = append(i.exits, exit)
		go func() { _ = cmd.Wait(); close(exit); h.Notify() }()
		h.mu.Lock()
		i.verifiers[name] = &sessionmcp.Verifier{Key: h.PublicKey, Plugin: d.Plugin, Server: name, Generation: i.status.Generation}
		h.mu.Unlock()
	}
	readyCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	for _, name := range names {
		endpoint := i.endpoints[name]
		for {
			c := mcp.NewClient(&mcp.Implementation{Name: "blade-host-probe", Version: "1"}, nil)
			session, e := c.Connect(readyCtx, &mcp.StreamableClientTransport{Endpoint: endpoint, HTTPClient: &http.Client{Timeout: 2 * time.Second, Transport: ProbeTransport{Token: probe}}, MaxRetries: -1}, nil)
			if e == nil {
				_, e = session.ListTools(readyCtx, nil)
				_ = session.Close()
			}
			if e == nil {
				unauth, _ := http.NewRequestWithContext(readyCtx, "POST", endpoint, strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
				unauth.Header.Set("Content-Type", "application/json")
				unauth.Header.Set("Accept", "application/json, text/event-stream")
				response, checkErr := h.client.Do(unauth)
				if checkErr != nil {
					return checkErr
				}
				response.Body.Close()
				if response.StatusCode != 401 && response.StatusCode != 403 {
					return errors.New("插件缺少签名中间件")
				}
				break
			}
			select {
			case <-readyCtx.Done():
				return readyCtx.Err()
			case <-time.After(100 * time.Millisecond):
			}
		}
	}
	h.mu.Lock()
	i.status.State = "ready"
	i.status.Reason = "可用"
	record(i)
	h.mu.Unlock()
	return nil
}
func (h *Host) stop(i *instance) {
	h.mu.Lock()
	i.status.State = "updating"
	i.status.Reason = "正在更新"
	record(i)
	h.mu.Unlock()
	deadline := time.Now().Add(30 * time.Second)
	for {
		h.mu.Lock()
		active := i.active
		h.mu.Unlock()
		if active == 0 || time.Now().After(deadline) {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	for _, cmd := range i.cmds {
		StopProcess(cmd)
	}
	timeout := time.NewTimer(5 * time.Second)
	defer timeout.Stop()
	for _, exit := range i.exits {
		select {
		case <-exit:
		case <-timeout.C:
			for _, cmd := range i.cmds {
				KillProcess(cmd)
			}
			for _, done := range i.exits {
				<-done
			}
			i.cmds = nil
			i.exits = nil
			return
		}
	}
	for _, cmd := range i.cmds {
		KillProcess(cmd)
	}
	i.cmds = nil
	i.exits = nil
}
func (h *Host) recover(ctx context.Context) {
	h.reconcile.Lock()
	defer h.reconcile.Unlock()
	h.mu.Lock()
	list := []*instance{}
	for _, i := range h.instances {
		list = append(list, i)
	}
	h.mu.Unlock()
	for _, i := range list {
		crashed := false
		for _, done := range i.exits {
			select {
			case <-done:
				crashed = true
			default:
			}
		}
		h.mu.Lock()
		retry := i.status.State == "failed" && time.Now().After(i.next)
		h.mu.Unlock()
		if crashed {
			h.stop(i)
			h.mu.Lock()
			i.status.State = "failed"
			i.status.Reason = "插件暂时不可用，正在恢复"
			record(i)
			i.next = time.Now().Add(min(30*time.Second, time.Second<<min(i.status.Restarts, 5)))
			h.mu.Unlock()
			continue
		}
		if retry {
			h.stop(i)
			h.mu.Lock()
			i.status.Restarts++
			i.status.State = "starting"
			i.status.Reason = "启动中"
			h.mu.Unlock()
			h.start(ctx, i)
		}
	}
}
func (h *Host) Close() {
	h.reconcile.Lock()
	defer h.reconcile.Unlock()
	for _, i := range h.instances {
		h.stop(i)
	}
}
func (h *Host) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/mcp/") {
		h.proxy(w, r)
		return
	}
	if !Authorized(r, h.Token) {
		http.Error(w, "unauthorized", 401)
		return
	}
	switch r.URL.Path {
	case "/notify":
		h.Notify()
		w.WriteHeader(202)
	case "/status":
		h.mu.Lock()
		states := []Status{}
		for _, i := range h.instances {
			states = append(states, i.status)
		}
		h.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(states)
	case "/restart":
		key := r.URL.Query().Get("key")
		h.mu.Lock()
		if i := h.instances[key]; i != nil {
			i.status.State = "updating"
			i.status.Reason = "正在更新"
		}
		h.mu.Unlock()
		go func() {
			h.reconcile.Lock()
			defer h.reconcile.Unlock()
			h.mu.Lock()
			i := h.instances[key]
			h.mu.Unlock()
			if i != nil {
				h.stop(i)
				h.start(context.Background(), i)
			}
		}()
		w.WriteHeader(202)
	default:
		http.NotFound(w, r)
	}
}
func (h *Host) proxy(w http.ResponseWriter, r *http.Request) {
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/mcp/"), "/")
	if len(parts) != 2 {
		http.NotFound(w, r)
		return
	}
	h.mu.Lock()
	i := h.instances[parts[0]]
	if i == nil || i.status.State != "ready" {
		h.mu.Unlock()
		http.Error(w, "插件正在更新或暂时不可用", 503)
		return
	}
	verifier := i.verifiers[parts[1]]
	endpoint, ok := i.endpoints[parts[1]]
	if !ok || verifier == nil {
		h.mu.Unlock()
		http.NotFound(w, r)
		return
	}
	count := r.Method == http.MethodPost
	if count {
		i.active++
	}
	h.mu.Unlock()
	if count {
		defer func() { h.mu.Lock(); i.active--; h.mu.Unlock() }()
	}
	if _, err := verifier.Verify(r, time.Now()); err != nil {
		http.Error(w, "插件请求未授权", 403)
		return
	}
	target, err := url.Parse(endpoint)
	if err != nil {
		http.Error(w, "插件服务不可用", 502)
		return
	}
	proxy := &httputil.ReverseProxy{Rewrite: func(r *httputil.ProxyRequest) {
		r.Out.URL.Scheme = target.Scheme
		r.Out.URL.Host = target.Host
		r.Out.URL.Path = target.Path
		r.Out.URL.RawPath = target.RawPath
		r.Out.URL.RawQuery = target.RawQuery
		r.Out.Host = target.Host
		r.SetXForwarded()
	}}
	proxy.ErrorHandler = func(w http.ResponseWriter, r *http.Request, err error) {
		http.Error(w, "插件暂时不可用，请检查已提交操作的结果", 502)
	}
	proxy.ServeHTTP(w, r)
}

func record(i *instance) {
	i.status.Recent = append(i.status.Recent, time.Now().UTC().Format(time.RFC3339)+" "+i.status.Reason)
	if len(i.status.Recent) > 8 {
		i.status.Recent = i.status.Recent[len(i.status.Recent)-8:]
	}
}
