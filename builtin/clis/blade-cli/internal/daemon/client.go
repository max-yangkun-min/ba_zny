package daemon

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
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

	"github.com/blade-hq/blade-agent/daemonrpc"
)

type ClientConfig struct {
	Backend   string
	Key       string
	Workspace string
	Hostname  string
	BladeHome string
	MachineID string
	Detach    bool
	// Managed 标记这个 daemon 是桌面客户端拉起的托管实例。托管实例拒绝原地自升级
	// （改由客户端安装包更新），单例逻辑也只接管自己托管的实例，不杀用户独立启动
	// 的 daemon。
	Managed          bool
	ManagedParentPID int
}

type Client struct {
	connectionCancel context.CancelFunc
	server           *Server
	conn             *websocket.Conn
	mu               sync.Mutex
	allowedPaths     []string
	lastLinkWrite time.Time
}

type daemonPIDInfo struct {
	PID       int    `json:"pid"`
	Backend   string `json:"backend,omitempty"`
	Key       string `json:"key,omitempty"`
	MachineID string `json:"machine_id,omitempty"`
	Version   string `json:"version,omitempty"`
	// Commit 与 Version 一起显示，dev 构建光看版本号分不出是哪次构建。
	Commit string `json:"commit,omitempty"`
	// Workspace 是重启时要还原的配置。不记的话 start/restart 只能猜。
	Workspace string `json:"workspace,omitempty"`
	// Managed 标记这条记录是桌面客户端托管的实例。
	Managed bool `json:"managed,omitempty"`
	// ManagedParentPID 是拉起这个托管 daemon 的桌面客户端主进程 PID。托管实例
	// 靠它监控父进程：父进程退出就跟着退，避免成为孤儿继续接受任务。start/restart
	// 时必须恢复，否则重启出来的托管实例会失去这层回收保护。
	ManagedParentPID int `json:"managed_parent_pid,omitempty"`
	// Exe 是这个进程当初从哪个二进制起来的。重启一律用当前二进制（这样更新过
	// 就自动生效），记下来是为了能看出"现在跑的还是不是那一个"。
	Exe string `json:"exe,omitempty"`
	// 进程自己记的连接状态，以及最后一次确认还连着的时间。
	Linked   string `json:"linked,omitempty"`
	LinkedAt int64  `json:"linked_at,omitempty"`
	// AliveAt 是进程无论连没连上都在刷的存活戳。
	//
	// 光看 PID 存在是不够的：进程异常退出后 PID 会被系统回收给别的程序，那时候
	// 拿这条记录去 kill 会打到无关进程上（SIGTERM 还会升级到 SIGKILL）。存活戳
	// 只有我们自己的进程会刷，过期就说明记录的主人已经不在了。
	AliveAt int64 `json:"alive_at,omitempty"`
}

// daemon 进程的三种状态。
const (
	StateConnecting = "connecting"
	StateRunning = "running"
	StateDead = "dead"
	StateStopped = "stopped"
)

const linkStaleAfter = 90 * time.Second

const (
	aliveInterval   = 15 * time.Second
	aliveStaleAfter = 60 * time.Second
)

type ClientStatus struct {
	// ID 是这条记录的稳定短句柄：由 machine_id 与 key 派生，重启不变。
	//
	// PID 每次重启都变，machine_id 又是整机唯一的（同一台机器上连不同后端的
	// 多个 daemon 会共用它），两者都不能用来指代"某一个 daemon"。
	ID string
	// Path 是这条记录所在的 pid 文件。start/restart 一律写回同一个文件——
	// 重新推导身份会写出第二条记录，同一个 daemon 就有了两个 ID。
	Path      string
	PID       int
	Backend   string
	Key       string
	MachineID string
	Version   string
	Commit    string
	Workspace string
	Exe       string
	// Managed 标记这条记录是桌面客户端托管的实例。
	Managed bool
	// ManagedParentPID 是托管实例的父进程 PID，restart/start 时要原样恢复。
	ManagedParentPID int
	// State 是 StateConnecting / StateRunning / StateDead 之一。
	State string
}

func currentExecutable() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	return exe
}

func recordID(machineID, key string) string {
	sum := sha256.Sum256([]byte(machineID + "\x00" + key))
	return hex.EncodeToString(sum[:4])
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
	cfg.Workspace = workspace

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
	defer server.shutdownRuntimes()
	transferBase, err := httpBaseURL(cfg.Backend)
	if err != nil {
		return fmt.Errorf("resolve transfer base URL: %w", err)
	}
	server.transferBaseURL = transferBase
	server.clientCfg = cfg

	client := &Client{
		server:       server,
		allowedPaths: []string{home},
	}
	server.reconnectAfterRollback = client.closeConnection
	server.disconnectForHandover = client.closeConnection
	server.eventSink = client.sendJSON
	server.runtimeInventoryRefresh = func() (any, error) {
		runtimes := discoverAgentRuntimes(server.home)
		client.sendJSON(map[string]any{"type": "runtime_inventory", "runtimes": runtimes})
		return map[string]any{"runtimes": runtimes}, nil
	}

	stopCtx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
	defer stop()
	if cfg.ManagedParentPID > 0 {
		go watchManagedParent(stopCtx, cfg.ManagedParentPID, stop)
	}

	fmt.Fprintf(os.Stderr, "blade daemon connect: workspace=%s machine_id=%s\n", workspace, cfg.MachineID)
	fmt.Fprintf(os.Stderr, "connecting to %s ...\n", cfg.Backend)
	go runAliveTicker(stopCtx, func() {
		server.stopMu.RLock()
		defer server.stopMu.RUnlock()
		if !server.stopping {
			touchAlive(cfg)
		}
	})

	delay := time.Second
	maxDelay := 60 * time.Second

	for {
		for server.runtimeIsStopping() {
			select {
			case <-stopCtx.Done():
				return nil
			case <-time.After(100 * time.Millisecond):
			}
		}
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
	connectionCtx, cancelConnection := context.WithCancel(ctx)
	c.mu.Lock()
	c.connectionCancel = cancelConnection
	c.mu.Unlock()
	defer func() { cancelConnection(); c.mu.Lock(); c.connectionCancel = nil; c.mu.Unlock() }()
	if c.server.runtimeIsStopping() {
		return context.Canceled
	}

	wsURL, err := buildWSURL(cfg.Backend, cfg.Key, cfg.Workspace, cfg.Hostname, cfg.BladeHome, cfg.MachineID, VersionLabel(Version, Commit))
	if err != nil {
		return err
	}

	conn, _, err := websocket.DefaultDialer.DialContext(connectionCtx, wsURL, nil)
	if err != nil {
		return fmt.Errorf("websocket dial: %w", err)
	}
	defer conn.Close()
	owner := &fileWriteOwner{}
	defer c.server.closeFileWriteOwner(owner)
	closeWatch := make(chan struct{})
	defer close(closeWatch)
	go func() {
		select {
		case <-connectionCtx.Done():
			_ = conn.Close()
		case <-closeWatch:
		}
	}()

	c.mu.Lock()
	c.conn = conn
	c.mu.Unlock()

	fmt.Fprintln(os.Stderr, "connected")
	c.markClientLinkState(cfg, StateRunning)
	defer c.markClientLinkState(cfg, StateConnecting)
	inventoryCtx, stopInventory := context.WithCancel(ctx)
	defer stopInventory()
	go c.runtimeInventoryLoop(inventoryCtx)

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
			c.refreshLinkState(cfg)
		case "config_update":
			c.handleConfigUpdate(msg)
		case "terminal_input", "terminal_resize":
			c.handleTerminalStreamMessage(msgType, msg)
		default:
			if _, hasID := msg["id"]; hasID {
				if _, hasMethod := msg["method"]; hasMethod {
					go c.handleRPCRequest(msgBytes, conn, owner)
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

func (c *Client) handleRPCRequest(raw []byte, conn *websocket.Conn, owner *fileWriteOwner) {
	var req request
	if err := json.Unmarshal(raw, &req); err != nil {
		return
	}
	req.writeOwner = owner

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

	c.mu.Lock()
	writeErr := errors.New("daemon connection was replaced")
	if c.conn == conn {
		writeErr = conn.WriteJSON(map[string]any{
			"type":   "response",
			"id":     idMsg.ID,
			"ok":     resp.OK,
			"result": resp.Result,
			"error":  resp.Error,
			"code":   resp.Code,
		})
	}
	c.mu.Unlock()
	if resp.afterWrite != nil {
		resp.afterWrite(writeErr)
	}
}

func rpcSummary(req request) string {
	switch req.Method {
	case daemonrpc.MethodExecuteCommand:
		var p executeCommandParams
		if json.Unmarshal(req.Params, &p) == nil {
			cmd := p.Command
			if len(cmd) > 80 {
				cmd = cmd[:80] + "..."
			}
			return fmt.Sprintf("cmd=%q cwd=%s", cmd, p.Cwd)
		}
	case daemonrpc.MethodReadFile:
		var p readFileParams
		if json.Unmarshal(req.Params, &p) == nil {
			return fmt.Sprintf("path=%s", p.Path)
		}
	case "write_file":
		var p writeFileParams
		if json.Unmarshal(req.Params, &p) == nil {
			return fmt.Sprintf("path=%s (%d bytes)", p.Path, len(p.ContentBase64)*3/4)
		}
	case daemonrpc.MethodListDir:
		var p listDirParams
		if json.Unmarshal(req.Params, &p) == nil {
			return fmt.Sprintf("path=%s", p.Path)
		}
	}
	return ""
}

func (c *Client) sendJSON(value any) { _ = c.writeJSON(value) }

func (c *Client) writeJSON(value any) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.conn == nil {
		return errors.New("daemon connection is unavailable")
	}
	return c.conn.WriteJSON(value)
}

// httpBaseURL 把 --backend 归一成能给 net/http 用的基址。
//
// --backend 接受 ws:// 和 wss://（见下面 buildWSURL 的 scheme 分支），拿它直接发
// HTTP 请求会得到 unsupported protocol scheme——控制连接连得好好的，大文件传输
// 却全挂。路径和查询串也要去掉，否则拼端点时会串进垃圾。
//
// 服务端拿到的 api_url 和大文件传输的基址是同一个概念，只算这一处，别各算一遍。
func httpBaseURL(backend string) (string, error) {
	u, err := url.Parse(backend)
	if err != nil {
		return "", fmt.Errorf("parse backend URL: %w", err)
	}
	switch u.Scheme {
	case "ws":
		u.Scheme = "http"
	case "wss":
		u.Scheme = "https"
	}
	u.Path = ""
	u.RawPath = ""
	u.RawQuery = ""
	u.Fragment = ""
	return strings.TrimRight(u.String(), "/"), nil
}

func buildWSURL(backend, key, workspace, hostname, bladeHome, machineID, daemonVersion string) (string, error) {
	u, err := url.Parse(backend)
	if err != nil {
		return "", fmt.Errorf("parse backend URL: %w", err)
	}

	apiBase, err := httpBaseURL(backend)
	if err != nil {
		return "", err
	}

	switch u.Scheme {
	case "https":
		u.Scheme = "wss"
	case "http":
		u.Scheme = "ws"
	case "ws", "wss":
	default:
		u.Scheme = "ws"
	}

	u.Path = "/ws/daemon"
	q := u.Query()
	q.Set("key", key)
	q.Set("api_url", apiBase)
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
	daemonMachineIDEnv  = "BLADE_DAEMON_MACHINE_ID"
	daemonChildEnv      = "BLADE_DAEMON_CHILD"
	daemonHandoverEnv = "BLADE_DAEMON_HANDOVER"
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
	configureDetachedProcess(cmd)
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

// FindRecord 按稳定 id 或 PID 找一条 daemon 记录。
//
// 两种都收：id 是重启后仍然有效的句柄，PID 只对正在跑的有效但用户从 list 里
// 一眼就能抄到。
func FindRecord(bladeHome, ref string) (ClientStatus, bool) {
	needle := strings.TrimSpace(ref)
	if needle == "" {
		return ClientStatus{}, false
	}
	for _, c := range ListClients(bladeHome) {
		if c.ID == needle {
			return c, true
		}
		if pid, err := strconv.Atoi(needle); err == nil && pid == c.PID && pid > 0 {
			return c, true
		}
	}
	return ClientStatus{}, false
}

// RelaunchClient 按记录里的配置重新拉起一个 daemon。
//
// **一律用当前二进制**（os.Executable），不是记录里的 Exe：更新过 blade 之后
// restart 就应该换成新的那一个，这正是自动更新要的行为。记录里的 Exe 只用来
// 让人看出"现在跑的还是不是原来那个"。
func RelaunchClient(bladeHome string, record ClientStatus) (int, error) {
	if strings.TrimSpace(record.Backend) == "" || strings.TrimSpace(record.Key) == "" {
		return 0, fmt.Errorf("这条记录缺少 backend 或 key，没法按原配置重启")
	}
	cfg := ClientConfig{
		Backend:          record.Backend,
		Key:              record.Key,
		Workspace:        record.Workspace,
		BladeHome:        bladeHome,
		MachineID:        record.MachineID,
		Managed:          record.Managed,
		ManagedParentPID: record.ManagedParentPID,
	}

	logPath := daemonLogPath(cfg)
	if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err != nil {
		return 0, fmt.Errorf("create log dir: %w", err)
	}
	logFile, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return 0, fmt.Errorf("open daemon log: %w", err)
	}
	defer logFile.Close()

	exe, err := os.Executable()
	if err != nil {
		return 0, fmt.Errorf("resolve executable: %w", err)
	}
	args := []string{"daemon", "connect", "--backend", cfg.Backend, "--key", cfg.Key}
	if strings.TrimSpace(cfg.Workspace) != "" {
		args = append(args, "--workspace", cfg.Workspace)
	}
	if cfg.Managed {
		args = append(args, "--managed")
	}
	if cfg.ManagedParentPID > 0 {
		args = append(args, "--managed-parent-pid", strconv.Itoa(cfg.ManagedParentPID))
	}
	cmd := exec.Command(exe, args...)
	cmd.Env = append(os.Environ(),
		daemonChildEnv+"=1",
		daemonMachineIDEnv+"="+record.MachineID,
	)
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	configureDetachedProcess(cmd)
	if err := cmd.Start(); err != nil {
		return 0, fmt.Errorf("start daemon: %w", err)
	}
	if err := writeRecordAt(record.Path, cmd.Process.Pid, record); err != nil {
		_ = cmd.Process.Kill()
		return 0, err
	}
	return cmd.Process.Pid, nil
}

func writeRecordAt(path string, pid int, record ClientStatus) error {
	info := daemonPIDInfo{
		PID:              pid,
		Backend:          record.Backend,
		Key:              record.Key,
		MachineID:        record.MachineID,
		Workspace:        record.Workspace,
		Managed:          record.Managed,
		ManagedParentPID: record.ManagedParentPID,
		Version:          Version,
		Commit:           Commit,
		Exe:              currentExecutable(),
		Linked:           StateConnecting,
		LinkedAt:         time.Now().Unix(),
		AliveAt:          time.Now().Unix(),
	}
	data, err := json.Marshal(info)
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0o600)
}

func waitForExit(pid int, timeout time.Duration) {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if !processAlive(pid) {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// StopRecord 停掉一条记录对应的进程，记录本身保留（重启要用它的配置）。
func StopRecord(bladeHome string, record ClientStatus) bool {
	info, ok := readPIDInfo(record.Path)
	if !ok {
		return false
	}
	if target, safe := signalTarget(info, time.Now()); safe {
		terminateProcess(target)
		waitForExit(target, 5*time.Second)
		return true
	}
	return false
}

func daemonPIDPathFor(bladeHome, machineID, key string) string {
	return filepath.Join(bladeHome, "daemon-"+safeFileToken(machineID)+"-"+safeFileToken(key)+".pid")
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
	if os.Getenv(daemonHandoverEnv) == "1" {
		return nil
	}
	path := daemonPIDPath(cfg)
	info, ok := readPIDInfo(path)
	if !ok || info.PID <= 0 || info.PID == os.Getpid() {
		if ok && info.PID > 0 {
			_ = os.Remove(path)
		}
		return nil
	}
	target, safe := signalTarget(info, time.Now())
	if cfg.Managed && !info.Managed && safe {
		return fmt.Errorf(
			"本机已有同服务器、同账号的非托管 daemon 在运行（pid=%d），请先用 blade daemon kill 停掉它",
			info.PID,
		)
	}
	if safe {
		terminateProcess(target)
	}
	_ = os.Remove(path)
	return nil
}

func runAliveTicker(ctx context.Context, update func()) {
	ticker := time.NewTicker(aliveInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			update()
		}
	}
}

func touchAlive(cfg ClientConfig) {
	path := daemonPIDPath(cfg)
	info, ok := readPIDInfo(path)
	if !ok {
		return
	}
	info.AliveAt = time.Now().Unix()
	if data, err := json.Marshal(info); err == nil {
		_ = os.WriteFile(path, data, 0o600)
	}
}

func (c *Client) refreshLinkState(cfg ClientConfig) {
	now := time.Now()
	c.mu.Lock()
	due := now.Sub(c.lastLinkWrite) >= 20*time.Second
	if due {
		c.lastLinkWrite = now
	}
	c.mu.Unlock()
	if due {
		c.markClientLinkState(cfg, StateRunning)
	}
}

func markLinkState(cfg ClientConfig, state string) {
	path := daemonPIDPath(cfg)
	info, ok := readPIDInfo(path)
	if !ok {
		return
	}
	info.Linked = state
	info.LinkedAt = time.Now().Unix()
	info.AliveAt = time.Now().Unix()
	if data, err := json.Marshal(info); err == nil {
		_ = os.WriteFile(path, data, 0o600)
	}
}

func writePIDFile(cfg ClientConfig, pid int) error {
	path := daemonPIDPath(cfg)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fmt.Errorf("create pid dir: %w", err)
	}
	info := daemonPIDInfo{
		PID: pid, Backend: cfg.Backend, Key: cfg.Key, MachineID: cfg.MachineID,
		Version:          Version,
		Commit:           Commit,
		Workspace:        cfg.Workspace,
		Managed:          cfg.Managed,
		ManagedParentPID: cfg.ManagedParentPID,
		Exe:              currentExecutable(),
		Linked: StateConnecting, LinkedAt: time.Now().Unix(),
		AliveAt: time.Now().Unix(),
	}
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
	return daemonPIDPathFor(cfg.BladeHome, cfg.MachineID, cfg.Key)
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
		result = append(result, ClientStatus{
			ID:               recordID(info.MachineID, info.Key),
			Path:             path,
			PID:              info.PID,
			Backend:          info.Backend,
			Key:              info.Key,
			MachineID:        info.MachineID,
			Version:          info.Version,
			Commit:           info.Commit,
			Workspace:        info.Workspace,
			Exe:              info.Exe,
			Managed:          info.Managed,
			ManagedParentPID: info.ManagedParentPID,
			State:            deriveClientState(info, processAlive(info.PID), time.Now()),
		})
	}
	return result
}

func deriveClientState(info daemonPIDInfo, alive bool, now time.Time) string {
	if info.Linked == StateStopped {
		return StateStopped
	}
	if !alive || !recordIsOurs(info, now) {
		return StateDead
	}
	if info.Linked != StateRunning {
		return StateConnecting
	}
	if info.LinkedAt > 0 && now.Sub(time.Unix(info.LinkedAt, 0)) > linkStaleAfter {
		return StateConnecting
	}
	return StateRunning
}

// PruneDeadClients 清掉进程已经不在的记录。
//
// ListClients 会把死掉的留着显示——不然用户永远看不到"它死了"这个事实，
// 只会觉得 daemon 凭空消失。但记录不能无限堆着，所以给一个显式的清理入口。
func PruneDeadClients(bladeHome string) int {
	pattern := filepath.Join(bladeHome, "daemon-*.pid")
	matches, _ := filepath.Glob(pattern)
	removed := 0
	for _, path := range matches {
		info, ok := readPIDInfo(path)
		if !ok || info.PID <= 0 || !processAlive(info.PID) {
			if os.Remove(path) == nil {
				removed++
			}
		}
	}
	return removed
}

func recordIsOurs(info daemonPIDInfo, now time.Time) bool {
	if info.Linked == StateStopped {
		return false
	}
	if info.AliveAt == 0 {
		return true
	}
	return now.Sub(time.Unix(info.AliveAt, 0)) <= aliveStaleAfter
}

func signalTarget(info daemonPIDInfo, now time.Time) (int, bool) {
	if info.PID <= 0 || !processAlive(info.PID) {
		return 0, false
	}
	if !recordIsOurs(info, now) {
		return 0, false
	}
	return info.PID, true
}

func KillClient(bladeHome string, pid int) error {
	pattern := filepath.Join(bladeHome, "daemon-*.pid")
	matches, _ := filepath.Glob(pattern)
	now := time.Now()
	for _, path := range matches {
		info, ok := readPIDInfo(path)
		if !ok || info.PID != pid {
			continue
		}
		if target, safe := signalTarget(info, now); safe {
			terminateProcess(target)
			markStopped(path, info)
			return nil
		}
		_ = os.Remove(path)
		return nil
	}
	return fmt.Errorf("daemon client (PID %d) not found", pid)
}

func markStopped(path string, info daemonPIDInfo) {
	info.Linked = StateStopped
	info.LinkedAt = 0
	info.AliveAt = 0
	data, err := json.Marshal(info)
	if err != nil {
		_ = os.Remove(path)
		return
	}
	_ = os.WriteFile(path, data, 0o600)
}

func KillAllClients(bladeHome string) int {
	pattern := filepath.Join(bladeHome, "daemon-*.pid")
	matches, _ := filepath.Glob(pattern)
	now := time.Now()
	killed := 0
	for _, path := range matches {
		info, ok := readPIDInfo(path)
		if !ok {
			_ = os.Remove(path)
			continue
		}
		if target, safe := signalTarget(info, now); safe {
			terminateProcess(target)
			markStopped(path, info)
			killed++
			continue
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
	if pinned := strings.TrimSpace(os.Getenv(daemonMachineIDEnv)); pinned != "" {
		return pinned, nil
	}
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

func (c *Client) closeConnection() {
	c.mu.Lock()
	cancel, conn := c.connectionCancel, c.conn
	c.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if conn != nil {
		_ = conn.Close()
	}
}

func (c *Client) markClientLinkState(cfg ClientConfig, state string) {
	if c.server == nil {
		markLinkState(cfg, state)
		return
	}
	c.server.stopMu.RLock()
	defer c.server.stopMu.RUnlock()
	if !c.server.stopping {
		markLinkState(cfg, state)
	}
}
