package daemon

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	osuser "os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
)

type ClientConfig struct {
	Backend   string
	Key       string
	Workspace string
	Hostname  string
	BladeHome string
	MachineID string
	Detach    bool
}

type Client struct {
	server       *Server
	conn         *websocket.Conn
	mu           sync.Mutex
	allowedPaths []string
}

type daemonPIDInfo struct {
	PID       int    `json:"pid"`
	Backend   string `json:"backend,omitempty"`
	Key       string `json:"key,omitempty"`
	MachineID string `json:"machine_id,omitempty"`
	Version   string `json:"version,omitempty"`
}

type ClientStatus struct {
	PID       int
	Backend   string
	Key       string
	MachineID string
	Version   string
}

func RunClient(ctx context.Context, cfg ClientConfig) error {
	workspace := strings.TrimSpace(cfg.Workspace)
	if workspace == "" {
		var err error
		workspace, err = os.Getwd()
		if err != nil {
			return fmt.Errorf("get cwd: %w", err)
		}
	}
	workspace, err := filepath.Abs(workspace)
	if err != nil {
		return fmt.Errorf("abs workspace: %w", err)
	}

	hostname, _ := os.Hostname()
	cfg.Hostname = hostname

	home, err := resolveUserHome()
	if err != nil {
		return fmt.Errorf("resolve user home: %w", err)
	}

	bladeHome := filepath.Join(home, ".blade")
	if err := os.MkdirAll(bladeHome, 0o755); err != nil {
		return fmt.Errorf("create blade home: %w", err)
	}
	cfg.BladeHome = bladeHome
	machineID, err := loadOrCreateMachineID(bladeHome)
	if err != nil {
		return fmt.Errorf("load machine id: %w", err)
	}
	cfg.MachineID = machineID

	if cfg.Detach && os.Getenv("BLADE_DAEMON_CHILD") != "1" {
		return startDetachedClient(cfg)
	}
	if err := claimClientSingleton(cfg); err != nil {
		return err
	}
	defer releaseClientSingleton(cfg)

	server := newClientServer(workspace, home)

	client := &Client{
		server:       server,
		allowedPaths: []string{home},
	}
	server.eventSink = client.sendJSON
	server.runtimeInventoryRefresh = func() (any, error) {
		runtimes := discoverAgentRuntimes(server.home)
		client.sendJSON(map[string]any{"type": "runtime_inventory", "runtimes": runtimes})
		return map[string]any{"runtimes": runtimes}, nil
	}

	stopCtx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
	defer stop()

	fmt.Fprintf(os.Stderr, "blade daemon connect: workspace=%s machine_id=%s\n", workspace, cfg.MachineID)
	fmt.Fprintf(os.Stderr, "connecting to %s ...\n", cfg.Backend)

	delay := time.Second
	maxDelay := 60 * time.Second

	for {
		err := client.connectAndRun(stopCtx, cfg)
		if stopCtx.Err() != nil {
			fmt.Fprintln(os.Stderr, "shutting down")
			return nil
		}
		if err != nil {
			fmt.Fprintf(os.Stderr, "connection error: %v, reconnecting in %v\n", err, delay)
		}

		select {
		case <-stopCtx.Done():
			return nil
		case <-time.After(delay):
		}

		delay = delay * 2
		if delay > maxDelay {
			delay = maxDelay
		}
	}
}

func newClientServer(workspace, home string) *Server {
	return &Server{
		workspace: filepath.Clean(workspace),
		home:      filepath.Clean(home),
	}
}

func resolveUserHome() (string, error) {
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		return filepath.Abs(home)
	}
	current, err := osuser.Current()
	if err != nil {
		return "", fmt.Errorf("lookup current OS user: %w", err)
	}
	if strings.TrimSpace(current.HomeDir) == "" {
		return "", errors.New("current OS user has no home directory")
	}
	return filepath.Abs(current.HomeDir)
}

func (c *Client) connectAndRun(ctx context.Context, cfg ClientConfig) error {
	wsURL, err := buildWSURL(cfg.Backend, cfg.Key, cfg.Workspace, cfg.Hostname, cfg.BladeHome, cfg.MachineID, Version)
	if err != nil {
		return err
	}

	conn, _, err := websocket.DefaultDialer.DialContext(ctx, wsURL, nil)
	if err != nil {
		return fmt.Errorf("websocket dial: %w", err)
	}
	defer conn.Close()

	c.mu.Lock()
	c.conn = conn
	c.mu.Unlock()

	fmt.Fprintln(os.Stderr, "connected")
	inventoryCtx, stopInventory := context.WithCancel(ctx)
	defer stopInventory()
	go c.runtimeInventoryLoop(inventoryCtx)

	// 消息循环
	for {
		if ctx.Err() != nil {
			return nil
		}
		_, msgBytes, err := conn.ReadMessage()
		if err != nil {
			return fmt.Errorf("read: %w", err)
		}

		var msg map[string]json.RawMessage
		if err := json.Unmarshal(msgBytes, &msg); err != nil {
			continue
		}

		msgType, _ := unquote(msg["type"])

		switch msgType {
		case "connected":
			c.handleConnected(msg)
		case "ping":
			c.sendJSON(map[string]string{"type": "pong"})
		case "config_update":
			c.handleConfigUpdate(msg)
		case "terminal_input", "terminal_resize":
			c.handleTerminalStreamMessage(msgType, msg)
		default:
			// RPC 请求（有 id + method 字段）
			if _, hasID := msg["id"]; hasID {
				if _, hasMethod := msg["method"]; hasMethod {
					go c.handleRPCRequest(msgBytes)
				}
			}
		}
	}
}

func (c *Client) handleTerminalStreamMessage(msgType string, msg map[string]json.RawMessage) {
	var params terminalSessionParams
	paramsRaw := msg["params"]
	if err := json.Unmarshal(paramsRaw, &params); err != nil {
		c.sendJSON(map[string]any{"type": "terminal_error", "session_id": params.SessionID, "error": err.Error()})
		return
	}
	var err error
	switch msgType {
	case "terminal_input":
		_, err = c.server.inputTerminalSession(params)
	case "terminal_resize":
		_, err = c.server.resizeTerminalSession(params)
	}
	if err != nil {
		c.sendJSON(map[string]any{"type": "terminal_error", "session_id": params.SessionID, "error": err.Error()})
	}
}

func (c *Client) handleConnected(msg map[string]json.RawMessage) {
	var userID string
	if raw, ok := msg["user_id"]; ok {
		json.Unmarshal(raw, &userID)
	}
	var paths []string
	if raw, ok := msg["allowed_paths"]; ok {
		json.Unmarshal(raw, &paths)
	}
	if len(paths) > 0 {
		c.updateAllowedPaths(paths)
	}
	fmt.Fprintf(os.Stderr, "registered: user=%s allowed_paths=%v\n", userID, paths)
	c.sendJSON(map[string]any{
		"type":     "runtime_inventory",
		"runtimes": discoverAgentRuntimes(c.server.home),
	})
}

func (c *Client) runtimeInventoryLoop(ctx context.Context) {
	ticker := time.NewTicker(60 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			c.sendJSON(map[string]any{
				"type":     "runtime_inventory",
				"runtimes": discoverAgentRuntimes(c.server.home),
			})
		}
	}
}

func (c *Client) handleConfigUpdate(msg map[string]json.RawMessage) {
	var paths []string
	if raw, ok := msg["allowed_paths"]; ok {
		json.Unmarshal(raw, &paths)
	}
	if len(paths) > 0 {
		c.updateAllowedPaths(paths)
		fmt.Fprintf(os.Stderr, "config updated: allowed_paths=%v\n", paths)
	}
}

func (c *Client) updateAllowedPaths(paths []string) {
	expanded := make([]string, 0, len(paths))
	for _, p := range paths {
		if strings.HasPrefix(p, "~/") || p == "~" {
			home, err := resolveUserHome()
			if err == nil {
				p = filepath.Join(home, p[2:])
			}
		}
		abs, err := filepath.Abs(p)
		if err == nil {
			expanded = append(expanded, abs)
		}
	}
	c.mu.Lock()
	c.allowedPaths = expanded
	c.mu.Unlock()
	c.server.mu.Lock()
	c.server.extraRoots = expanded
	c.server.mu.Unlock()
}

func (c *Client) handleRPCRequest(raw []byte) {
	var req request
	if err := json.Unmarshal(raw, &req); err != nil {
		return
	}

	var idMsg struct {
		ID string `json:"id"`
	}
	json.Unmarshal(raw, &idMsg)

	start := time.Now()
	summary := rpcSummary(req)
	fmt.Fprintf(os.Stderr, "[rpc] %s %s ...\n", req.Method, summary)

	resp := c.server.dispatch(req)

	elapsed := time.Since(start)
	if resp.OK {
		fmt.Fprintf(os.Stderr, "[rpc] %s %s OK (%v)\n", req.Method, summary, elapsed.Round(time.Millisecond))
	} else {
		fmt.Fprintf(os.Stderr, "[rpc] %s %s FAIL: %s (%v)\n", req.Method, summary, resp.Error, elapsed.Round(time.Millisecond))
	}

	c.sendJSON(map[string]any{
		"type":   "response",
		"id":     idMsg.ID,
		"ok":     resp.OK,
		"result": resp.Result,
		"error":  resp.Error,
		"code":   resp.Code,
	})
}

func rpcSummary(req request) string {
	switch req.Method {
	case "execute_command":
		var p executeCommandParams
		if json.Unmarshal(req.Params, &p) == nil {
			cmd := p.Command
			if len(cmd) > 80 {
				cmd = cmd[:80] + "..."
			}
			return fmt.Sprintf("cmd=%q cwd=%s", cmd, p.Cwd)
		}
	case "read_file":
		var p readFileParams
		if json.Unmarshal(req.Params, &p) == nil {
			return fmt.Sprintf("path=%s", p.Path)
		}
	case "write_file":
		var p writeFileParams
		if json.Unmarshal(req.Params, &p) == nil {
			return fmt.Sprintf("path=%s (%d bytes)", p.Path, len(p.ContentBase64)*3/4)
		}
	case "list_dir":
		var p listDirParams
		if json.Unmarshal(req.Params, &p) == nil {
			return fmt.Sprintf("path=%s", p.Path)
		}
	}
	return ""
}

func (c *Client) sendJSON(v any) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.conn != nil {
		c.conn.WriteJSON(v)
	}
}

func buildWSURL(backend, key, workspace, hostname, bladeHome, machineID, daemonVersion string) (string, error) {
	u, err := url.Parse(backend)
	if err != nil {
		return "", fmt.Errorf("parse backend URL: %w", err)
	}

	apiURL := *u
	switch apiURL.Scheme {
	case "ws":
		apiURL.Scheme = "http"
	case "wss":
		apiURL.Scheme = "https"
	}
	apiURL.Path = ""
	apiURL.RawPath = ""
	apiURL.RawQuery = ""
	apiURL.Fragment = ""

	switch u.Scheme {
	case "https":
		u.Scheme = "wss"
	case "http":
		u.Scheme = "ws"
	case "ws", "wss":
		// 已经是 ws scheme
	default:
		u.Scheme = "ws"
	}

	u.Path = "/ws/daemon"
	q := u.Query()
	q.Set("key", key)
	q.Set("api_url", apiURL.String())
	if workspace != "" {
		q.Set("workspace", workspace)
	}
	if hostname != "" {
		q.Set("hostname", hostname)
	}
	if bladeHome != "" {
		q.Set("blade_home", bladeHome)
		q.Set("user_home", filepath.Dir(bladeHome))
	}
	if machineID != "" {
		q.Set("machine_id", machineID)
	}
	if daemonVersion != "" {
		q.Set("daemon_version", daemonVersion)
	}
	q.Set("os", runtime.GOOS)
	q.Set("arch", runtime.GOARCH)
	u.RawQuery = q.Encode()
	return u.String(), nil
}

func unquote(raw json.RawMessage) (string, bool) {
	if raw == nil {
		return "", false
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return "", false
	}
	return s, true
}

const (
	daemonMachineIDFile = "daemon-machine-id"
	daemonChildEnv      = "BLADE_DAEMON_CHILD"
)

func startDetachedClient(cfg ClientConfig) error {
	if err := stopExistingClient(cfg); err != nil {
		return err
	}

	logPath := daemonLogPath(cfg)
	if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err != nil {
		return fmt.Errorf("create log dir: %w", err)
	}
	logFile, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return fmt.Errorf("open daemon log: %w", err)
	}
	defer logFile.Close()

	exe, err := os.Executable()
	if err != nil {
		return fmt.Errorf("resolve executable: %w", err)
	}
	cmd := exec.Command(exe, os.Args[1:]...)
	cmd.Env = append(os.Environ(), daemonChildEnv+"=1")
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start daemon: %w", err)
	}
	if err := writePIDFile(cfg, cmd.Process.Pid); err != nil {
		_ = cmd.Process.Kill()
		return err
	}
	fmt.Fprintf(os.Stderr, "blade daemon started: pid=%d log=%s\n", cmd.Process.Pid, logPath)
	return nil
}

func claimClientSingleton(cfg ClientConfig) error {
	if err := stopExistingClient(cfg); err != nil {
		return err
	}
	return writePIDFile(cfg, os.Getpid())
}

func releaseClientSingleton(cfg ClientConfig) {
	path := daemonPIDPath(cfg)
	if readPIDFile(path) == os.Getpid() {
		_ = os.Remove(path)
	}
}

func stopExistingClient(cfg ClientConfig) error {
	path := daemonPIDPath(cfg)
	pid := readPIDFile(path)
	if pid <= 0 || pid == os.Getpid() {
		if pid > 0 {
			_ = os.Remove(path)
		}
		return nil
	}
	terminateProcess(pid)
	_ = os.Remove(path)
	return nil
}

func writePIDFile(cfg ClientConfig, pid int) error {
	path := daemonPIDPath(cfg)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fmt.Errorf("create pid dir: %w", err)
	}
	info := daemonPIDInfo{PID: pid, Backend: cfg.Backend, Key: cfg.Key, MachineID: cfg.MachineID, Version: Version}
	data, err := json.Marshal(info)
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0o600)
}

func readPIDFile(path string) int {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	var info daemonPIDInfo
	if err := json.Unmarshal(data, &info); err == nil {
		return info.PID
	}
	pid, _ := strconv.Atoi(strings.TrimSpace(string(data)))
	return pid
}

func readPIDInfo(path string) (daemonPIDInfo, bool) {
	data, err := os.ReadFile(path)
	if err != nil {
		return daemonPIDInfo{}, false
	}
	var info daemonPIDInfo
	if err := json.Unmarshal(data, &info); err != nil {
		return daemonPIDInfo{}, false
	}
	return info, true
}

func daemonPIDPath(cfg ClientConfig) string {
	return filepath.Join(cfg.BladeHome, "daemon-"+safeFileToken(cfg.MachineID)+"-"+safeFileToken(cfg.Key)+".pid")
}

func daemonLogPath(cfg ClientConfig) string {
	return filepath.Join(cfg.BladeHome, "logs", "daemon-"+safeFileToken(cfg.MachineID)+"-"+safeFileToken(cfg.Key)+".log")
}

func terminateProcess(pid int) {
	proc, err := os.FindProcess(pid)
	if err != nil {
		return
	}
	_ = proc.Signal(syscall.SIGTERM)
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if !processAlive(pid) {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	_ = proc.Kill()
}

func ListClients(bladeHome string) []ClientStatus {
	pattern := filepath.Join(bladeHome, "daemon-*.pid")
	matches, _ := filepath.Glob(pattern)
	var result []ClientStatus
	for _, path := range matches {
		info, ok := readPIDInfo(path)
		if !ok || info.PID <= 0 {
			continue
		}
		if !processAlive(info.PID) {
			_ = os.Remove(path)
			continue
		}
		result = append(result, ClientStatus{
			PID:       info.PID,
			Backend:   info.Backend,
			Key:       info.Key,
			MachineID: info.MachineID,
			Version:   info.Version,
		})
	}
	return result
}

func KillClient(bladeHome string, pid int) error {
	pattern := filepath.Join(bladeHome, "daemon-*.pid")
	matches, _ := filepath.Glob(pattern)
	for _, path := range matches {
		if readPIDFile(path) == pid {
			terminateProcess(pid)
			_ = os.Remove(path)
			return nil
		}
	}
	return fmt.Errorf("daemon client (PID %d) not found", pid)
}

func KillAllClients(bladeHome string) int {
	pattern := filepath.Join(bladeHome, "daemon-*.pid")
	matches, _ := filepath.Glob(pattern)
	killed := 0
	for _, path := range matches {
		pid := readPIDFile(path)
		if pid > 0 && processAlive(pid) {
			terminateProcess(pid)
			killed++
		}
		_ = os.Remove(path)
	}
	return killed
}

func safeFileToken(s string) string {
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		}
	}
	if b.Len() == 0 {
		return "default"
	}
	return b.String()
}

func loadOrCreateMachineID(bladeHome string) (string, error) {
	path := filepath.Join(bladeHome, daemonMachineIDFile)
	if data, err := os.ReadFile(path); err == nil {
		if id := strings.TrimSpace(string(data)); id != "" {
			return id, nil
		}
	} else if !os.IsNotExist(err) {
		return "", err
	}

	id, err := newMachineID()
	if err != nil {
		return "", err
	}
	if err := os.WriteFile(path, []byte(id+"\n"), 0o600); err != nil {
		return "", err
	}
	return id, nil
}

func newMachineID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80

	buf := make([]byte, 36)
	hex.Encode(buf[0:8], b[0:4])
	buf[8] = '-'
	hex.Encode(buf[9:13], b[4:6])
	buf[13] = '-'
	hex.Encode(buf[14:18], b[6:8])
	buf[18] = '-'
	hex.Encode(buf[19:23], b[8:10])
	buf[23] = '-'
	hex.Encode(buf[24:36], b[10:16])
	return string(buf), nil
}
