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
	// 上次把心跳写进 pid 文件的时间，用来节流写盘。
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
	// StateConnecting 进程活着，但还没连上后端——刚启动，或者掉线正在重连。
	StateConnecting = "connecting"
	// StateRunning 进程活着且连着后端，正常干活。
	StateRunning = "running"
	// StateDead 进程没了。pid 文件还在，说明它不是被正常停掉的。
	StateDead = "dead"
	// StateStopped 被 kill 主动停掉。记录留着供 start 还原配置。
	//
	// 和 dead 分开：dead 是"它自己没的"，stopped 是"我们停的"，前者值得提醒
	// 用户清理，后者是正常状态。
	StateStopped = "stopped"
)

// 心跳多久没刷新就不再认为它在正常运行。服务端每 30 秒 ping 一次，漏 3 拍。
const linkStaleAfter = 90 * time.Second

// 进程自己每 aliveInterval 刷一次存活戳，超过 aliveStaleAfter 没刷就当它不在了。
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

// currentExecutable 返回当前二进制路径，解析不出来时返回空串而不是报错——
// 它只用于展示和诊断，不该让它挡住 daemon 启动。
func currentExecutable() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	return exe
}

// recordID 由 machine_id 与 key 派生出稳定短 id。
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
	// 回填解析后的绝对路径：记录里存的必须是真正在用的工作区，不是命令行原样。
	// 不回填的话，没传 --workspace 的 daemon 记录里是空的，restart 时就不带这个
	// 参数，子进程改用 os.Getwd()——工作区会被悄悄挪到执行 restart 时所在的目录。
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
	// 大文件传输另开 HTTP 连接，地址用这里实际连通的 backend，不用服务端下发的
	// ——反向代理后面服务端看到的是内网地址。归一成 http(s)：--backend 可以是
	// ws://，直接拿去发 HTTP 请求会报 unsupported protocol scheme。
	transferBase, err := httpBaseURL(cfg.Backend)
	if err != nil {
		return fmt.Errorf("resolve transfer base URL: %w", err)
	}
	server.transferBaseURL = transferBase
	// 升级要用它拼下载地址、按原配置拉接班进程。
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

	// 上报带 commit 的完整版本：设置页和 computers 接口显示的都是这个值。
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
	// 这条连接结束就意味着又在重连了，别把状态留在"运行中"骗人。
	defer c.markClientLinkState(cfg, StateConnecting)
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
			// 借服务端的 ping 刷新时间戳：没有它就分不出"连着"和"卡死了"。
			c.refreshLinkState(cfg)
		case "config_update":
			c.handleConfigUpdate(msg)
		case "terminal_input", "terminal_resize":
			c.handleTerminalStreamMessage(msgType, msg)
		default:
			// RPC 请求（有 id + method 字段）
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

	// A request and its reply belong to the connection that admitted it. Never
	// send a late result on a replacement connection after reconnecting.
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
		// 已经是 ws scheme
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
	// daemonHandoverEnv 标记这个进程是升级时接班的那一个。
	//
	// 平时新进程启动会按单例逻辑把已有的那个杀掉；交接升级里那正是我们要留着的
	// 后路——新的连上之前，老的必须一直活着。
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
	// 托管实例 restart/start 之后仍是托管：丢了 --managed 会让接起来的进程变回
	// 「非托管」，服务端又能对它做原地自升级，绕过「走客户端安装包更新」的门。
	if cfg.Managed {
		args = append(args, "--managed")
	}
	// 同时恢复父进程监控参数：丢了 --managed-parent-pid，重启出来的托管实例就
	// 不会 watchManagedParent，桌面客户端退出后它会成为孤儿 daemon 继续接受任务。
	if cfg.ManagedParentPID > 0 {
		args = append(args, "--managed-parent-pid", strconv.Itoa(cfg.ManagedParentPID))
	}
	cmd := exec.Command(exe, args...)
	// 子进程标记：不让它再走一次 detach 分支，否则会无限套娃。
	// 同时钉住身份，让它写回同一条记录。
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
	// 写回原来那个文件，别按 cfg 重新推导路径：子进程起来后也会写它自己的
	// 记录，两边算出不同路径的话，一次启动会留下两条记录、两个 ID。
	if err := writeRecordAt(record.Path, cmd.Process.Pid, record); err != nil {
		_ = cmd.Process.Kill()
		return 0, err
	}
	return cmd.Process.Pid, nil
}

// writeRecordAt 按已有记录的配置写一条新状态：换 PID、版本换成当前二进制的。
//
// 不去读原文件：restart 时旧进程退出会把它自己的记录删掉（releaseClientSingleton），
// 要求文件必须存在的话，restart 会变成"停掉了、记录没了、也没起来"——最糟的结果。
// 配置我们手里就有，直接写。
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

// waitForExit 等一个进程真的退出，最多等 timeout。
//
// restart 要先停再起：不等的话新旧两个进程会短暂同时活着抢同一条记录，
// 谁最后写谁赢，结果不确定。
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
		// 接班进程不许杀前任：升级失败时要靠它继续顶着。
		// 前任会在确认我们连上之后自己退出。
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
	// 同一条记录上已有实例：只有托管实例接管托管实例。桌面客户端不杀用户
	// 独立启动的 daemon——那是用户自己的连接，客户端只能提示「已有连接」。
	// 非托管实例（CLI 手动 connect）仍按原行为杀掉同记录的旧实例。
	if cfg.Managed && !info.Managed {
		return fmt.Errorf(
			"本机已有同服务器、同账号的非托管 daemon 在运行（pid=%d），请先用 blade daemon kill 停掉它",
			info.PID,
		)
	}
	// 和 kill 走同一道守卫：PID 存在不等于它还是我们的 daemon。进程异常退出后
	// PID 会被系统回收给别的程序，无条件 terminate 会打死无关进程（SIGTERM 还会
	// 升级到 SIGKILL）。上一轮只加固了 kill，漏了这条路径。
	if target, safe := signalTarget(info, time.Now()); safe {
		terminateProcess(target)
	}
	_ = os.Remove(path)
	return nil
}

// runAliveTicker 无论连没连上都持续刷存活戳。
//
// 连接状态那条只在连上时才刷，所以一个一直连不上后端的 daemon 光靠它会被当成
// 已经死了；而存活戳的用途是"这条记录的主人还在不在"，跟连没连上无关。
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

// refreshLinkState 节流刷新心跳时间戳。每 30 秒来一次 ping，没必要每次都写盘。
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

// markLinkState 把连接状态落到 pid 文件，供 `blade daemon list` 读取。
// 进程自己是唯一知道"连上没有"的人，光看进程活着分不出"正在重连"和"正常干活"。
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
		// 刚落地时还没连上，先记连接中；连上之后再翻成运行中。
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

// deriveClientState 由"进程还在不在"和"最后一次确认连着是什么时候"推出状态。
//
// 连不上后端就是连接中——它一直在重试。心跳过期也算连接中而不是运行中：
// 进程可能卡死或者悄悄掉线了，这时候说"运行中"是在骗人。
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

// recordIsOurs 判断这条记录的主人是不是还活着。
//
// 老版本写的记录没有存活戳，只能退回"PID 还在就算数"——那是升级前的既有行为，
// 不因为升级把用户正在跑的 daemon 变成不可管理。新记录一律按存活戳判。
func recordIsOurs(info daemonPIDInfo, now time.Time) bool {
	if info.Linked == StateStopped {
		// 我们自己停的，进程已经不在了。那个 PID 可能已经归别人。
		return false
	}
	if info.AliveAt == 0 {
		return true
	}
	return now.Sub(time.Unix(info.AliveAt, 0)) <= aliveStaleAfter
}

// signalTarget 返回可以安全发信号的 PID。
//
// PID 存在不等于它是我们的 daemon：进程异常退出后 PID 会被回收给别的程序。
// 只对存活戳还新鲜的记录发信号，否则宁可不动——错杀一个无关进程比留一条
// 记录不清理糟糕得多。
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
			// 记录留着：blade daemon start <ID> 要靠它还原配置。删掉的话
			// start 只对崩溃的 daemon 有效，对主动停掉的反而找不到——
			// 而"停了再起来"恰恰是 start 最常见的用途。用 prune 显式清理。
			markStopped(path, info)
			return nil
		}
		// 记录的主人已经不在了，PID 可能被系统回收给了别的程序。
		// 只清记录，不发信号。
		_ = os.Remove(path)
		return nil
	}
	return fmt.Errorf("daemon client (PID %d) not found", pid)
}

// markStopped 把记录标成"已停止"，保留配置供 start 还原。
//
// 状态字段清空后 deriveClientState 会判成 dead（进程确实没了），列表里显示
// "死掉了"，但配置还在，start <ID> 能按它拉起来。
func markStopped(path string, info daemonPIDInfo) {
	info.Linked = StateStopped
	info.LinkedAt = 0
	// 存活戳清零并不足以收回发信号的资格：老记录没有这个字段，recordIsOurs
	// 对 0 会返回 true。所以用显式的 stopped 状态来判定。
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
		// 主人已经不在的记录直接清掉，不发信号。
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
	// 重启拉起的子进程带着父进程指定的身份：pid 文件名由 machine id 和 key 拼成，
	// 子进程要是自己重新推导，就会写出第二份记录、同一个 daemon 出现两个 ID。
	// 让父子按构造对齐，而不是靠两边算出来碰巧一样。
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
