package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"os"
	"os/signal"
	"os/user"
	"runtime"
	"path/filepath"
	"sort"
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
}

type Client struct {
	server       *Server
	conn         *websocket.Conn
	mu           sync.Mutex
	allowedPaths []string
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
	cfg.MachineID = generateMachineID()

	home, err := os.UserHomeDir()
	if err != nil {
		home = workspace
	}

	bladeHome := filepath.Join(home, ".blade")
	os.MkdirAll(bladeHome, 0o755)
	cfg.BladeHome = bladeHome

	server := &Server{
		workspace: filepath.Clean(workspace),
		home:      filepath.Clean(bladeHome),
	}

	client := &Client{
		server:       server,
		allowedPaths: []string{home},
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

func (c *Client) connectAndRun(ctx context.Context, cfg ClientConfig) error {
	wsURL, err := buildWSURL(cfg.Backend, cfg.Key, cfg.Workspace, cfg.Hostname, cfg.BladeHome, cfg.MachineID)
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
			home, err := os.UserHomeDir()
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

func buildWSURL(backend, key, workspace, hostname, bladeHome, machineID string) (string, error) {
	u, err := url.Parse(backend)
	if err != nil {
		return "", fmt.Errorf("parse backend URL: %w", err)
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
	if workspace != "" {
		q.Set("workspace", workspace)
	}
	if hostname != "" {
		q.Set("hostname", hostname)
	}
	if bladeHome != "" {
		q.Set("blade_home", bladeHome)
	}
	userHome, _ := os.UserHomeDir()
	if userHome != "" {
		q.Set("user_home", userHome)
	}
	if machineID != "" {
		q.Set("machine_id", machineID)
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

func generateMachineID() string {
	hostname, _ := os.Hostname()
	username := ""
	if u, err := user.Current(); err == nil {
		username = u.Username
	}
	macs := getMACAddresses()
	raw := hostname + "|" + username + "|" + strings.Join(macs, ",")
	h := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(h[:])[:12]
}

func getMACAddresses() []string {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	var macs []string
	for _, iface := range ifaces {
		if iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		mac := iface.HardwareAddr.String()
		if mac != "" {
			macs = append(macs, mac)
		}
	}
	sort.Strings(macs)
	return macs
}
