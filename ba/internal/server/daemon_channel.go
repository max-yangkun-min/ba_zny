package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/admission"
	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/users"
	"github.com/blade-hq/blade-agent/daemonrpc"
	"github.com/google/uuid"
	"github.com/gorilla/websocket"
)

const (
	daemonWSPath       = "/ws/daemon"
	daemonTerminalPath = "/api/daemon/instances/{instance_id}/cli-sessions/{session_id}/stream"
)

type daemonChannel struct {
	ctx          context.Context
	db           *sql.DB
	keyIdentity  func(context.Context, string) (string, string, error)
	userIdentity func(context.Context, *http.Request, bool) (string, error)
	capture      func(context.Context, string, string, json.RawMessage) error

	handshakes map[string]*daemonHandshake
	checkKey   func(context.Context, string) (*users.PATStatus, error)

	// Serialize registration and persisted changes with connection control.
	stateMu     sync.Mutex
	mu          sync.Mutex
	connections map[string]*daemonConnection
}

type daemonHandshake struct {
	mu      sync.Mutex
	waiters int
}

type daemonSocket struct {
	socket  *websocket.Conn
	writeMu sync.Mutex
}

type daemonConnection struct {
	daemonSocket
	id, user, key string
	deviceKey     bool
	done          chan struct{}
	pending       map[string]daemonPending
	terminals     map[string]map[*daemonSocket]struct{}
}

type daemonPending struct {
	method string
	reply  chan daemonFrame
}

type daemonFrame struct {
	Type       string           `json:"type"`
	ID         string           `json:"id"`
	SessionID  string           `json:"session_id"`
	OK         bool             `json:"ok"`
	Code       json.RawMessage  `json:"code"`
	Error      string           `json:"error"`
	Result     json.RawMessage  `json:"result"`
	Runtimes   []map[string]any `json:"runtimes"`
	raw        json.RawMessage
	persistErr error
}

func (f daemonFrame) errorCode() string {
	var code string
	if json.Unmarshal(f.Code, &code) == nil {
		return code
	}
	return ""
}

func (c *daemonSocket) send(message any) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return writeDaemonSocket(c.socket, message)
}

func writeDaemonSocket(socket *websocket.Conn, message any) error {
	_ = socket.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if err := socket.WriteJSON(message); err != nil {
		_ = socket.Close()
		return err
	}
	return nil
}

func (d *daemonChannel) connection(id string) *daemonConnection {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.connections[id]
}

func (d *daemonChannel) remove(c *daemonConnection, reason string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.connections[c.id] != c {
		return
	}
	d.removeLocked(c, reason)
}

func (d *daemonChannel) removeLocked(c *daemonConnection, reason string) {
	delete(d.connections, c.id)
	close(c.done)
	_ = c.socket.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(4002, reason), time.Now().Add(100*time.Millisecond))
	_ = c.socket.Close()
	for _, subscribers := range c.terminals {
		for socket := range subscribers {
			_ = socket.socket.Close()
		}
	}
}

func (d *daemonChannel) lockHandshake(machine string) func() {
	d.mu.Lock()
	if d.handshakes == nil {
		d.handshakes = make(map[string]*daemonHandshake)
	}
	lock := d.handshakes[machine]
	if lock == nil {
		lock = &daemonHandshake{}
		d.handshakes[machine] = lock
	}
	lock.waiters++
	d.mu.Unlock()
	lock.mu.Lock()
	return func() {
		lock.mu.Unlock()
		d.mu.Lock()
		lock.waiters--
		if lock.waiters == 0 {
			delete(d.handshakes, machine)
		}
		d.mu.Unlock()
	}
}

var daemonUpgrader = websocket.Upgrader{
	HandshakeTimeout: 5 * time.Second,
	CheckOrigin:      func(*http.Request) bool { return true },
}

func (d *daemonChannel) websocket(w http.ResponseWriter, r *http.Request) {
	c, err := d.register(w, r)
	if err != nil {
		slog.Warn("daemon handshake failed", "error", err)
	}
	if c == nil {
		return
	}
	admission.ReleaseAfterUpgrade(r.Context())
	defer d.remove(c, "daemon disconnected")
	go d.heartbeat(c)
	for {
		_, raw, err := c.socket.ReadMessage()
		if err != nil {
			return
		}
		var frame daemonFrame
		if json.Unmarshal(raw, &frame) != nil {
			continue
		}
		frame.raw = raw
		switch frame.Type {
		case "response":
			d.mu.Lock()
			pending := c.pending[frame.ID]
			delete(c.pending, frame.ID)
			d.mu.Unlock()
			if pending.reply != nil {
				if pending.method == "runtime_inventory_refresh" && frame.OK {
					var result struct {
						Runtimes []map[string]any `json:"runtimes"`
					}
					if json.Unmarshal(frame.Result, &result) == nil && result.Runtimes != nil {
						frame.persistErr = d.persistCurrentFrame(c, daemonFrame{Type: "runtime_inventory", Runtimes: result.Runtimes})
					}
				}
				pending.reply <- frame
			}
		case "pong", "runtime_inventory":
			err = d.persistCurrentFrame(c, frame)
		case "daemon:capture_frame", "daemon:capture_stopped":
			if strings.TrimSpace(frame.SessionID) != "" && d.connection(c.id) == c {
				err = d.capture(d.ctx, c.id, c.user, raw)
			}
		case "terminal_output", "terminal_exit", "terminal_error":
			d.broadcastTerminal(c, frame)
		}
		if err != nil {
			slog.Warn("daemon frame processing failed", "daemon_id", c.id, "type", frame.Type, "error", err)
		}
	}
}

func (d *daemonChannel) register(w http.ResponseWriter, r *http.Request) (*daemonConnection, error) {
	query := r.URL.Query()
	key, machine := query.Get("key"), query.Get("machine_id")
	deviceKey := key != ""
	if !deviceKey {
		// Account keys belong in an explicit header. The query parameter
		// remains reserved for the dedicated device credential.
		value, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if ok {
			key = value
		}
	}
	if key == "" {
		http.Error(w, "missing key", http.StatusForbidden)
		return nil, nil
	}
	unlock := d.lockHandshake(machine)
	defer unlock()
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	var user string
	var err error
	if deviceKey && !strings.HasPrefix(key, "dk_") {
		http.Error(w, "invalid key", http.StatusForbidden)
		return nil, nil
	}
	if !deviceKey {
		user, _, err = d.keyIdentity(ctx, key)
	}
	d.stateMu.Lock()
	defer d.stateMu.Unlock()
	if deviceKey {
		err = d.db.QueryRowContext(ctx, "SELECT user_id FROM user_preferences WHERE key = 'daemon.key' AND value = $1", key).Scan(&user)
	}
	if err != nil || user == "" {
		var upstream *auth.UpstreamError
		if errors.As(err, &upstream) && upstream.Status >= 500 ||
			deviceKey && err != nil && !errors.Is(err, sql.ErrNoRows) {
			http.Error(w, "daemon authentication unavailable", http.StatusServiceUnavailable)
			return nil, err
		}
		http.Error(w, "invalid key", http.StatusForbidden)
		return nil, nil
	}
	if machine == "" {
		http.Error(w, "missing machine_id", http.StatusForbidden)
		return nil, nil
	}

	socket, err := daemonUpgrader.Upgrade(w, r, nil)
	if err != nil {
		return nil, err
	}
	instance, err := d.upsert(ctx, user, machine, query)
	if err != nil {
		_ = socket.Close()
		return nil, err
	}
	c := &daemonConnection{id: instance.id, user: user, key: key, deviceKey: deviceKey, daemonSocket: daemonSocket{socket: socket}, done: make(chan struct{}),
		pending: make(map[string]daemonPending), terminals: make(map[string]map[*daemonSocket]struct{})}
	c.socket.SetReadLimit(32 << 20)
	c.writeMu.Lock()
	d.mu.Lock()
	if old := d.connections[c.id]; old != nil {
		d.removeLocked(old, "replaced by new connection")
	}
	d.connections[c.id] = c
	d.mu.Unlock()
	err = writeDaemonSocket(socket, map[string]any{"type": "connected", "daemon_id": c.id, "user_id": user,
		"label": instance.label, "allowed_paths": instance.paths, "agent_runtimes": instance.runtimes})
	c.writeMu.Unlock()
	if err != nil {
		d.remove(c, "handshake failed")
		return nil, err
	}
	return c, nil
}

func (d *daemonChannel) heartbeat(c *daemonConnection) {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-d.ctx.Done():
			d.remove(c, "server shutdown")
			return
		case <-c.done:
			return
		case <-ticker.C:
			if d.keyRevoked(c) {
				d.remove(c, "daemon key revoked")
				return
			}
			if c.send(map[string]string{"type": "ping"}) != nil {
				return
			}
		}
	}
}

func (d *daemonChannel) keyRevoked(c *daemonConnection) bool {
	ctx, cancel := context.WithTimeout(d.ctx, 3*time.Second)
	defer cancel()
	if c.deviceKey {
		var current string
		err := d.db.QueryRowContext(ctx, "SELECT value FROM user_preferences WHERE user_id=$1 AND key='daemon.key'", c.user).Scan(&current)
		return errors.Is(err, sql.ErrNoRows) || err == nil && current != c.key
	}
	_, err := d.checkKey(ctx, c.key)
	var upstream *auth.UpstreamError
	return errors.As(err, &upstream) && upstream.Status == http.StatusUnauthorized
}

type daemonRPCError struct {
	status  int
	message string
}

func (e *daemonRPCError) Error() string { return e.message }

func daemonDisconnected(id string) *daemonRPCError {
	return &daemonRPCError{409, fmt.Sprintf("daemon %s not connected", id)}
}

func daemonInterrupted(c *daemonConnection, method string) *daemonRPCError {
	switch method {
	case "runtime_inventory_refresh", "terminal_session_start", "terminal_session_list", "terminal_session_input", "terminal_session_poll", "terminal_session_resize", "terminal_session_stop":
		return &daemonRPCError{410, "当前 daemon 版本过低或已崩溃，请升级 daemon 后重试"}
	default:
		return daemonDisconnected(c.id)
	}
}

func (d *daemonChannel) call(ctx context.Context, c *daemonConnection, method string, params json.RawMessage, timeout time.Duration) (daemonFrame, *daemonRPCError) {
	id := strings.ReplaceAll(uuid.NewString(), "-", "")[:12]
	reply := make(chan daemonFrame, 1)
	d.mu.Lock()
	if d.connections[c.id] != c {
		d.mu.Unlock()
		return daemonFrame{}, daemonInterrupted(c, method)
	}
	c.pending[id] = daemonPending{method: method, reply: reply}
	d.mu.Unlock()
	defer func() {
		d.mu.Lock()
		delete(c.pending, id)
		d.mu.Unlock()
	}()
	if len(params) == 0 || string(params) == "null" {
		params = json.RawMessage("{}")
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	if err := c.send(daemonrpc.WSRequest[json.RawMessage]{ID: id, Method: method, Params: params}); err != nil {
		return daemonFrame{}, daemonInterrupted(c, method)
	}
	select {
	case frame := <-reply:
		if frame.persistErr != nil {
			return daemonFrame{}, &daemonRPCError{503, "daemon inventory unavailable"}
		}
		if !frame.OK && frame.errorCode() == "unknown_method" {
			return daemonFrame{}, &daemonRPCError{410, "当前 daemon 版本过低，请升级 daemon 后再使用该功能"}
		}
		return frame, nil
	case <-c.done:
		return daemonFrame{}, daemonInterrupted(c, method)
	case <-ctx.Done():
		return daemonFrame{}, &daemonRPCError{504, "daemon RPC timeout: " + method}
	}
}

func (d *daemonChannel) broadcastTerminal(c *daemonConnection, frame daemonFrame) {
	d.mu.Lock()
	var subscribers []*daemonSocket
	for socket := range c.terminals[frame.SessionID] {
		subscribers = append(subscribers, socket)
	}
	d.mu.Unlock()
	for _, socket := range subscribers {
		_ = socket.send(frame.raw)
	}
}

func (d *daemonChannel) terminal(w http.ResponseWriter, r *http.Request) {
	user, err := d.userIdentity(r.Context(), r, true)
	c := d.connection(r.PathValue("instance_id"))
	if err != nil || user == "" || c == nil || c.user != user {
		http.Error(w, "terminal unavailable", http.StatusForbidden)
		return
	}
	upgrader := websocket.Upgrader{HandshakeTimeout: 5 * time.Second}
	socket, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	admission.ReleaseAfterUpgrade(r.Context())
	defer socket.Close()
	terminal := &daemonSocket{socket: socket}
	socket.SetReadLimit(1 << 20)
	session := r.PathValue("session_id")
	d.mu.Lock()
	if d.connections[c.id] != c {
		d.mu.Unlock()
		return
	}
	if c.terminals[session] == nil {
		c.terminals[session] = make(map[*daemonSocket]struct{})
	}
	c.terminals[session][terminal] = struct{}{}
	d.mu.Unlock()
	defer func() {
		d.mu.Lock()
		delete(c.terminals[session], terminal)
		if len(c.terminals[session]) == 0 {
			delete(c.terminals, session)
		}
		d.mu.Unlock()
	}()
	if err := d.runTerminal(r.Context(), c, terminal, session); err != nil {
		_ = terminal.send(map[string]any{"type": "terminal_error", "session_id": session, "error": err.Error()})
	}
}

func (d *daemonChannel) runTerminal(ctx context.Context, c *daemonConnection, terminal *daemonSocket, session string) error {
	params, _ := json.Marshal(map[string]any{"session_id": session, "offset": 0})
	frame, rpcErr := d.call(ctx, c, "terminal_session_poll", params, 10*time.Second)
	if rpcErr != nil {
		return rpcErr
	}
	if !frame.OK {
		return errors.New(firstNonEmpty(frame.Error, "daemon 请求失败"))
	}
	snapshot := map[string]any{}
	_ = json.Unmarshal(frame.Result, &snapshot)
	if snapshot == nil {
		snapshot = map[string]any{}
	}
	snapshot["type"], snapshot["session_id"] = "terminal_snapshot", session
	if err := terminal.send(snapshot); err != nil {
		return nil
	}
	for {
		_, raw, err := terminal.socket.ReadMessage()
		if err != nil {
			return nil
		}
		var message struct {
			Type string `json:"type"`
			Data string `json:"data"`
			Rows int    `json:"rows"`
			Cols int    `json:"cols"`
		}
		if json.Unmarshal(raw, &message) != nil {
			continue
		}
		params := map[string]any{"session_id": session}
		switch message.Type {
		case "input":
			params["data"] = message.Data
		case "resize":
			if message.Rows == 0 {
				message.Rows = 30
			}
			if message.Cols == 0 {
				message.Cols = 100
			}
			params["rows"], params["cols"] = message.Rows, message.Cols
		case "detach", "close":
			return nil
		default:
			continue
		}
		if err := c.send(map[string]any{"type": "terminal_" + message.Type, "params": params}); err != nil {
			return daemonDisconnected(c.id)
		}
	}
}
