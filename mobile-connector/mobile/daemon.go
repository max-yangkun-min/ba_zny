// Package mobile 的 daemon client：手机作为「又一台 blade daemon 节点」连后端。
//
// 与 blade ln 的电脑 daemon 同构：连 /ws/daemon，用 daemon key（dk_xxx）鉴权，
// 收 daemonrpc 请求（execute_command / read_file / write_file / list_dir / path_info），
// 执行后回 response。区别只有执行环境：命令走 PRoot，文件走 proot rootfs 路径。
//
// 注意：本包能独立被 gomobile 构建，所以不在编译期依赖 daemonrpc 包，而是在这里
// 声明所需的 method 名与 JSON 结构（与 daemonrpc 包保持一字不差的对齐）。
package mobile

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/url"
	"sync"
	"time"
)

// daemon 协议里的 method 名，与 blade-agent/daemonrpc 包的常量对齐。
const (
	methodExecuteCommand = "execute_command"
	methodReadFile       = "read_file"
	methodWriteFile      = "write_file"
	methodListDir        = "list_dir"
	methodPathInfo       = "path_info"
)

// daemonRPCRequest 是后端发来的 RPC 请求。id 是本次请求的关联 id。
type daemonRPCRequest struct {
	ID     string          `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

// daemonRPCResponse 是手机回给后端的响应。
type daemonRPCResponse struct {
	Type   string `json:"type"`
	ID     string `json:"id"`
	OK     bool   `json:"ok"`
	Result any    `json:"result,omitempty"`
	Error  string `json:"error,omitempty"`
	Code   string `json:"code,omitempty"`
}

// daemonServerMsg 是后端主动发的非 RPC 消息（connected / ping）。
type daemonServerMsg struct {
	Type string `json:"type"`
	ID   string `json:"id"`
}

// DaemonExecutor 由 Kotlin 实现，执行真正的命令/文件操作。
//
// method 是 execute_command / read_file / write_file / list_dir / path_info 之一；
// paramsJSON 是该 method 的原始 params JSON；返回结果 JSON（与 daemonrpc 对齐）。
// 这一层与 remote-adb 时代的 CommandHandler 同构：Go 只当管道，执行在 JVM 侧。
type DaemonExecutor interface {
	Execute(method, paramsJSON string) string
}

var daemonExecutor DaemonExecutor

// SetDaemonExecutor 由 Kotlin 层在启动 daemon 前注入执行器。
func SetDaemonExecutor(exec DaemonExecutor) {
	daemonExecutor = exec
}

// daemonState 是 daemon 连接的运行态。
type daemonState struct {
	mu        sync.Mutex
	ctx       context.Context
	cancel    context.CancelFunc
	running   bool
	connected bool
	lastErr   string
}

var daemon daemonState

// StartDaemon 连后端 /ws/daemon，作为 daemon 节点常驻，直到 StopDaemon。
//
// backend 是 ws(s)://host 形式；key 是 daemon key（dk_xxx）；machineID 是设备
// 稳定标识（由 Kotlin 生成并持久化）；hostname 是显示名。os/arch 由本包填为
// android/arm64（gomobile 目标固定）。
func StartDaemon(backend, key, machineID, hostname string) error {
	daemon.mu.Lock()
	if daemon.running {
		daemon.mu.Unlock()
		return fmt.Errorf("daemon already running")
	}
	ctx, cancel := context.WithCancel(context.Background())
	daemon.ctx = ctx
	daemon.cancel = cancel
	daemon.running = true
	daemon.lastErr = ""
	daemon.mu.Unlock()

	go func() {
		defer func() {
			daemon.mu.Lock()
			daemon.running = false
			daemon.mu.Unlock()
		}()
		daemonReconnectLoop(ctx, backend, key, machineID, hostname)
	}()
	return nil
}

// StopDaemon 断开 daemon 连接。未运行时调用安全。
func StopDaemon() {
	daemon.mu.Lock()
	c := daemon.cancel
	daemon.cancel = nil
	daemon.running = false
	daemon.mu.Unlock()
	if c != nil {
		c()
	}
}

// DaemonConnected 报告 daemon 当前是否连着后端。
func DaemonConnected() bool {
	daemon.mu.Lock()
	defer daemon.mu.Unlock()
	return daemon.connected
}

// DaemonLastError 返回最近一次连接错误。
func DaemonLastError() string {
	daemon.mu.Lock()
	defer daemon.mu.Unlock()
	return daemon.lastErr
}

func daemonReconnectLoop(ctx context.Context, backend, key, machineID, hostname string) {
	delay := time.Second
	const maxDelay = 60 * time.Second
	for {
		if ctx.Err() != nil {
			return
		}
		if err := daemonRunOnce(ctx, backend, key, machineID, hostname); err != nil {
			daemon.mu.Lock()
			daemon.lastErr = err.Error()
			daemon.mu.Unlock()
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
		if delay *= 2; delay > maxDelay {
			delay = maxDelay
		}
	}
}

func daemonRunOnce(ctx context.Context, backend, key, machineID, hostname string) error {
	wsURL, err := buildDaemonWSURL(backend, key, machineID, hostname)
	if err != nil {
		return err
	}
	log.Printf("daemon: dialing %s (machine=%s os=android arch=arm64)", wsURL, machineID)
	conn, err := dialDaemonWS(ctx, wsURL)
	if err != nil {
		return err
	}
	defer conn.Close()

	// 等 connected 消息确认注册成功。
	for ctx.Err() == nil {
		payload, err := conn.readText()
		if err != nil {
			return fmt.Errorf("read connected: %w", err)
		}
		var msg daemonServerMsg
		if err := json.Unmarshal(payload, &msg); err != nil {
			continue
		}
		if msg.Type == "connected" {
			log.Printf("daemon: connected (payload=%s)", string(payload))
			break
		}
		// 注册前不会来别的，忽略。
	}

	daemon.mu.Lock()
	daemon.connected = true
	daemon.mu.Unlock()
	defer func() {
		daemon.mu.Lock()
		daemon.connected = false
		daemon.mu.Unlock()
	}()

	// 主循环：收 ping / rpc 请求。
	for ctx.Err() == nil {
		payload, err := conn.readText()
		if err != nil {
			return fmt.Errorf("read: %w", err)
		}
		var msg daemonServerMsg
		if err := json.Unmarshal(payload, &msg); err != nil {
			continue
		}
		switch msg.Type {
		case "ping":
			log.Printf("daemon: ping -> pong")
			_ = conn.writeText([]byte(`{"type":"pong"}`))
		case "":
			// RPC 请求：有 id 和 method，无 type。
			var req daemonRPCRequest
			if err := json.Unmarshal(payload, &req); err != nil || req.ID == "" || req.Method == "" {
				continue
			}
			log.Printf("daemon: RPC id=%s method=%s", req.ID, req.Method)
			go daemonHandleRPC(conn, req)
		default:
			// 其他主动消息（config_update 等）手机侧暂不处理。
		}
	}
	return nil
}

// daemonHandleRPC 执行一次 RPC，回 response。
func daemonHandleRPC(conn *wsConn, req daemonRPCRequest) {
	resp := daemonRPCResponse{Type: "response", ID: req.ID}

	exec := daemonExecutor
	if exec == nil {
		resp.OK = false
		resp.Error = "phone executor not ready"
		resp.Code = "transport_unavailable"
		_ = conn.writeText(mustJSON(resp))
		return
	}

	rawResult := exec.Execute(req.Method, string(req.Params))
	var result map[string]any
	if err := json.Unmarshal([]byte(rawResult), &result); err != nil {
		resp.OK = false
		resp.Error = "bad result from executor: " + err.Error()
		resp.Code = "exec_failed"
		_ = conn.writeText(mustJSON(resp))
		return
	}

	// 结果里若带 ok/error/code，直接透传；否则视为成功。
	if ok, found := result["ok"].(bool); found && !ok {
		resp.OK = false
		if e, _ := result["error"].(string); e != "" {
			resp.Error = e
		}
		if c, _ := result["code"].(string); c != "" {
			resp.Code = c
		}
	} else {
		resp.OK = true
		resp.Result = result["result"]
		if resp.Result == nil {
			// 无 result 字段时，把整个结果当 result 回传。
			resp.Result = result
		}
	}
	_ = conn.writeText(mustJSON(resp))
}

func mustJSON(v any) []byte {
	b, _ := json.Marshal(v)
	return b
}

// buildDaemonWSURL 拼 /ws/daemon 的握手 URL，与 blade daemon client 的 buildWSURL 对齐。
func buildDaemonWSURL(backend, key, machineID, hostname string) (string, error) {
	u, err := url.Parse(backend)
	if err != nil {
		return "", fmt.Errorf("parse backend: %w", err)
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
	q.Set("machine_id", machineID)
	if hostname != "" {
		q.Set("hostname", hostname)
	}
	q.Set("os", "android")
	q.Set("arch", "arm64")
	u.RawQuery = q.Encode()
	return u.String(), nil
}

// dialDaemonWS 用文本消息 WebSocket 连 /ws/daemon。
func dialDaemonWS(ctx context.Context, wsURL string) (*wsConn, error) {
	return dialWebSocket(ctx, wsURL, "")
}
