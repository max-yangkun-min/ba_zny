package socketiogateway

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/apprpc"
	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/sessioncap"
	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/zishang520/socket.io/servers/socket/v3"
)

type applicationTicket struct {
	Application string `json:"application_id"`
	Nonce       string `json:"nonce"`
	Expires     int64  `json:"expires"`
}

func (g *Gateway) ticketSignature(raw string) []byte {
	mac := hmac.New(sha256.New, g.key)
	mac.Write([]byte("blade-application-channel\x00" + raw))
	return mac.Sum(nil)
}
func (g *Gateway) ApplicationTicket(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Origin") != "" {
		http.Error(w, "应用连接仅供后端使用", 403)
		return
	}
	if len(g.key) == 0 || g.auth == nil {
		http.Error(w, "应用连接认证不可用", 503)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	select {
	case g.authSlots <- struct{}{}:
	case <-ctx.Done():
		http.Error(w, "应用连接认证繁忙", 503)
		return
	}
	id, err := g.auth(ctx, r)
	<-g.authSlots
	if err != nil {
		status := http.StatusServiceUnavailable
		var upstream *auth.UpstreamError
		if errors.Is(err, auth.ErrUnauthorized) {
			status = http.StatusUnauthorized
		}
		if errors.As(err, &upstream) && upstream.Status < 500 {
			status = upstream.Status
		}
		http.Error(w, "应用连接认证暂不可用", status)
		return
	}
	if id.UserID == "" || sessioncap.SessionID(id.UserID) != "" {
		http.Error(w, "应用连接鉴权失败", http.StatusUnauthorized)
		return
	}
	var input struct {
		Application string `json:"application_id"`
	}
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&input) != nil || !apprpc.ValidProvider(input.Application) {
		http.Error(w, "应用标识无效", 400)
		return
	}
	ticket := applicationTicket{input.Application, uuid.NewString(), time.Now().Add(time.Minute).Unix()}
	raw, _ := json.Marshal(ticket)
	payload := base64.RawURLEncoding.EncodeToString(raw)
	token := payload + "." + base64.RawURLEncoding.EncodeToString(g.ticketSignature(payload))
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{"token": token, "expires_at": ticket.Expires})
}

type applicationFrame struct {
	ID      string            `json:"id,omitempty"`
	Method  string            `json:"method,omitempty"`
	User    string            `json:"user,omitempty"`
	Params  json.RawMessage   `json:"params,omitempty"`
	Result  any               `json:"result,omitempty"`
	Error   *applicationError `json:"error,omitempty"`
	Event   string            `json:"event,omitempty"`
	Args    *wireValue        `json:"args,omitempty"`
	AckID   string            `json:"ack_id,omitempty"`
	Handle  string            `json:"handle,omitempty"`
	Message *apprpc.Message   `json:"message,omitempty"`
}

var errApplicationBusy = errors.New("应用认证暂不可用")

type applicationError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}
type applicationUser struct {
	mu       sync.Mutex
	identity Identity
	token    string
	peer     *peer
	events   chan func()
}
type applicationAck struct {
	user     string
	callback socket.Ack
	timer    *time.Timer
}
type applicationConnection struct {
	gateway   *Gateway
	request   *http.Request
	conn      *websocket.Conn
	ctx       context.Context
	cancel    context.CancelFunc
	rpc       *apprpc.Session
	out       chan []byte
	bytes     atomic.Int64
	mu        sync.Mutex
	users     map[string]*applicationUser
	providers map[string]string
	acks      map[string]*applicationAck
	pending   map[string]bool
	slots     chan struct{}
	controls  chan struct{}
}

func (g *Gateway) ApplicationHandler(tools *apprpc.Gateway) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Origin") != "" {
			http.Error(w, "应用连接仅供后端使用", 403)
			return
		}
		var token string
		for _, protocol := range websocket.Subprotocols(r) {
			if strings.HasPrefix(protocol, "blade-channel.") {
				token = strings.TrimPrefix(protocol, "blade-channel.")
			}
		}
		parts := strings.Split(token, ".")
		var ticket applicationTicket
		if len(g.key) == 0 || len(parts) != 2 || len(token) > 8192 {
			http.Error(w, "应用连接鉴权失败", 401)
			return
		}
		signature, err := base64.RawURLEncoding.DecodeString(parts[1])
		raw, decodeErr := base64.RawURLEncoding.DecodeString(parts[0])
		if err != nil || decodeErr != nil || !hmac.Equal(signature, g.ticketSignature(parts[0])) || json.Unmarshal(raw, &ticket) != nil || ticket.Expires <= time.Now().Unix() || !apprpc.ValidProvider(ticket.Application) {
			http.Error(w, "应用连接鉴权失败", 401)
			return
		}
		conn, err := (&websocket.Upgrader{HandshakeTimeout: 10 * time.Second, Subprotocols: []string{"blade-application"}}).Upgrade(w, r, nil)
		if err != nil {
			return
		}
		ctx, cancel := context.WithCancel(g.ctx)
		app := &applicationConnection{gateway: g, request: r, conn: conn, ctx: ctx, cancel: cancel, out: make(chan []byte, 256), users: map[string]*applicationUser{}, providers: map[string]string{}, acks: map[string]*applicationAck{}, pending: map[string]bool{}, slots: make(chan struct{}, 128), controls: make(chan struct{}, 8)}
		g.mu.Lock()
		if g.stopping.Load() {
			g.mu.Unlock()
			cancel()
			_ = conn.Close()
			return
		}
		g.applications[app] = true
		g.wg.Add(1)
		g.mu.Unlock()
		defer func() { app.close(); g.mu.Lock(); delete(g.applications, app); g.mu.Unlock(); g.wg.Done() }()
		app.rpc, err = tools.NewSession(func(handle string, m apprpc.Message) error {
			app.mu.Lock()
			user := app.providers[handle]
			app.mu.Unlock()
			if user == "" {
				return errors.New("工具来源已关闭")
			}
			if m.Method == "provider/closed" {
				app.mu.Lock()
				delete(app.providers, handle)
				app.mu.Unlock()
				return app.send(applicationFrame{Method: "tool/closed", User: user, Handle: handle})
			}
			return app.send(applicationFrame{Method: "tool/message", User: user, Handle: handle, Message: &m})
		})
		if err != nil {
			return
		}
		go app.write()
		go func() {
			select {
			case <-ctx.Done():
			case <-app.rpc.Done():
				cancel()
			}
			_ = conn.Close()
		}()
		conn.SetReadLimit(8 << 20)
		_ = conn.SetReadDeadline(time.Now().Add(90 * time.Second))
		conn.SetPongHandler(func(string) error { return conn.SetReadDeadline(time.Now().Add(90 * time.Second)) })
		for {
			var frame applicationFrame
			if conn.ReadJSON(&frame) != nil {
				return
			}
			app.receive(frame)
		}
	})
}
func (a *applicationConnection) send(frame applicationFrame) error {
	raw, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	if a.enqueue(raw) {
		return nil
	}
	a.cancel()
	return errors.New("应用连接发送积压")
}

func (a *applicationConnection) enqueue(raw []byte) bool {
	for {
		pending := a.bytes.Load()
		if pending+int64(len(raw)) > 8<<20 {
			return false
		}
		if a.bytes.CompareAndSwap(pending, pending+int64(len(raw))) {
			break
		}
	}
	select {
	case a.out <- raw:
		return true
	default:
		a.bytes.Add(-int64(len(raw)))
		return false
	}
}

func (a *applicationConnection) sendRunner(frame applicationFrame) error {
	raw, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	// Replay can exceed the connection's memory budget. Wait for the writer
	// between frames instead of treating the whole history as live backlog.
	ctx, cancel := context.WithTimeout(a.ctx, 5*time.Second)
	defer cancel()
	tick := time.NewTicker(20 * time.Millisecond)
	defer tick.Stop()
	for {
		if a.ctx.Err() != nil {
			return errors.New("应用连接已关闭")
		}
		if a.enqueue(raw) {
			return nil
		}
		select {
		case <-ctx.Done():
			a.cancel()
			return errors.New("应用连接发送积压")
		case <-tick.C:
		}
	}
}
func (a *applicationConnection) write() {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-a.ctx.Done():
			return
		case raw := <-a.out:
			_ = a.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
			err := a.conn.WriteMessage(websocket.TextMessage, raw)
			a.bytes.Add(-int64(len(raw)))
			if err != nil {
				a.cancel()
				return
			}
		case <-ticker.C:
			if a.conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second)) != nil {
				a.cancel()
				return
			}
		}
	}
}

func applicationErrorCode(method string, err error) string {
	authentication := method == "user/bind" || method == "socket/connect"
	if errors.Is(err, errApplicationBusy) || (authentication && (errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled))) {
		return "auth_busy"
	}
	if errors.Is(err, auth.ErrUnauthorized) {
		return "unauthorized"
	}
	return "request_failed"
}

// fail preserves the same failure channel as dispatch: request ACK or system:error.
func (a *applicationConnection) fail(frame applicationFrame, code, message string) {
	if frame.ID != "" {
		_ = a.send(applicationFrame{ID: frame.ID, User: frame.User, Error: &applicationError{code, message}})
	} else if frame.Method == "socket/event" {
		args := encode([]any{map[string]any{"ok": false, "status": "error", "code": code, "message": message}})
		_ = a.send(applicationFrame{User: frame.User, Event: "system:error", Args: &args})
	}
}
func (a *applicationConnection) receive(frame applicationFrame) {
	if frame.Method == "ping" && frame.User == "" && frame.ID == "" {
		_ = a.conn.SetReadDeadline(time.Now().Add(90 * time.Second))
		_ = a.send(applicationFrame{Method: "pong"})
		return
	}
	if len(frame.ID) > 128 || !apprpc.ValidProvider(frame.User) {
		a.cancel()
		return
	}
	if frame.Method == "event/ack" {
		a.mu.Lock()
		ack := a.acks[frame.AckID]
		if ack != nil && ack.user == frame.User {
			delete(a.acks, frame.AckID)
		} else {
			ack = nil
		}
		a.mu.Unlock()
		if ack != nil {
			ack.timer.Stop()
			var data wireValue
			if json.Unmarshal(frame.Params, &data) == nil {
				value, err := decode(data)
				if args, ok := value.([]any); ok && err == nil {
					ack.callback(args, nil)
					return
				}
			}
			ack.callback(nil, errors.New("应用事件确认参数无效"))
		}
		return
	}
	if frame.Method == "tool/result" {
		a.mu.Lock()
		owner := a.providers[frame.Handle]
		a.mu.Unlock()
		if owner == frame.User && frame.Message != nil {
			a.rpc.Receive(frame.Handle, *frame.Message)
		}
		return
	}
	a.mu.Lock()
	u := a.users[frame.User]
	duplicate := frame.ID != "" && a.pending[frame.ID]
	if frame.ID != "" && !duplicate {
		a.pending[frame.ID] = true
	}
	a.mu.Unlock()
	if duplicate {
		a.cancel()
		return
	}
	pool := a.slots
	var event struct {
		Event string    `json:"event"`
		Args  wireValue `json:"args"`
	}
	if frame.Method == "socket/event" {
		if json.Unmarshal(frame.Params, &event) != nil {
			a.mu.Lock()
			delete(a.pending, frame.ID)
			a.mu.Unlock()
			a.fail(frame, "invalid_params", "应用事件参数无效")
			return
		}
		if event.Event == "chat:stop" || event.Event == "asr:stop" || event.Event == "chat:queue:cancel" {
			pool = a.controls
		}
	}
	select {
	case pool <- struct{}{}:
	default:
		a.mu.Lock()
		delete(a.pending, frame.ID)
		a.mu.Unlock()
		code := "busy"
		if frame.Method == "user/bind" || frame.Method == "socket/connect" {
			code = "auth_busy"
		}
		a.fail(frame, code, "应用请求繁忙，请稍后重试")
		return
	}
	var once sync.Once
	reply := func(result any, err error) {
		once.Do(func() {
			<-pool
			a.mu.Lock()
			delete(a.pending, frame.ID)
			a.mu.Unlock()
			if err != nil {
				a.fail(frame, applicationErrorCode(frame.Method, err), err.Error())
			} else if frame.ID != "" {
				_ = a.send(applicationFrame{ID: frame.ID, User: frame.User, Result: result})
			}
		})
	}
	if u == nil && frame.Method == "user/bind" {
		// Unverified bindings are bounded by admission and never enter the retained user map.
		go func() {
			candidate := &applicationUser{events: make(chan func(), 128)}
			result, err := a.control(candidate, frame)
			if err == nil {
				a.mu.Lock()
				if a.ctx.Err() != nil || a.users[frame.User] != nil {
					err = errApplicationBusy
				} else {
					a.users[frame.User] = candidate
					go a.runUser(candidate)
				}
				a.mu.Unlock()
			}
			reply(result, err)
		}()
		return
	}
	if u == nil {
		reply(nil, errors.New("用户尚未绑定"))
		return
	}
	if frame.Method == "socket/event" {
		operation := func() {
			u.mu.Lock()
			p := u.peer
			u.mu.Unlock()
			if p == nil {
				reply(nil, errors.New("用户事件连接已关闭"))
				return
			}
			valid := false
			for _, name := range Events {
				if name == event.Event {
					valid = true
					break
				}
			}
			if !valid {
				reply(nil, errors.New("不支持的应用事件"))
				return
			}
			value, err := decode(event.Args)
			args, ok := value.([]any)
			if err != nil || !ok {
				reply(nil, errors.New("应用事件参数无效"))
				return
			}
			var ack socket.Ack
			if frame.ID != "" {
				ack = socket.Ack(func(values []any, err error) { reply(encode(values), err) })
			}
			a.gateway.dispatch(p, p.identity.SocketID, event.Event, args, ack)
			if ack == nil {
				reply(nil, nil)
			}
		}
		a.enqueueUser(frame.User, u, operation, reply)
		return
	}
	operation := func() {
		u.mu.Lock()
		defer u.mu.Unlock()
		a.mu.Lock()
		retained := a.users[frame.User] == u
		a.mu.Unlock()
		if !retained {
			reply(nil, errors.New("用户绑定已关闭"))
			return
		}
		result, err := a.control(u, frame)
		if frame.Method == "user/unbind" || (frame.Method == "user/bind" && err != nil) {
			a.clearUser(frame.User, u)
			u.token = ""
			a.mu.Lock()
			if a.users[frame.User] == u {
				delete(a.users, frame.User)
				close(u.events)
			}
			a.mu.Unlock()
		}
		reply(result, err)
		if frame.Method == "socket/connect" && err == nil {
			u.peer.ready.Store(true)
		}
	}
	a.enqueueUser(frame.User, u, operation, reply)
}
func (a *applicationConnection) runUser(u *applicationUser) {
	for {
		select {
		case <-a.ctx.Done():
			return
		case operation, ok := <-u.events:
			if !ok {
				return
			}
			operation()
		}
	}
}
func (a *applicationConnection) enqueueUser(key string, u *applicationUser, operation func(), reply func(any, error)) {
	a.mu.Lock()
	if a.users[key] == u && a.ctx.Err() == nil {
		select {
		case u.events <- operation:
			a.mu.Unlock()
			return
		default:
		}
	}
	a.mu.Unlock()
	reply(nil, errApplicationBusy)
}
func (a *applicationConnection) control(u *applicationUser, frame applicationFrame) (any, error) {
	ctx, cancel := context.WithTimeout(a.ctx, 10*time.Second)
	defer cancel()
	if a.gateway.stopping.Load() {
		return nil, errors.New("服务正在关闭")
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if frame.Method == "user/bind" {
		var input struct {
			Token  string `json:"token"`
			UserID string `json:"user_id"`
		}
		if json.Unmarshal(frame.Params, &input) != nil || input.Token == "" || len(input.Token) > 8192 {
			return nil, errors.New("用户授权无效")
		}
		if u.token != "" && u.token != input.Token {
			a.clearUser(frame.User, u)
			u.token = ""
		}
		req := a.request.Clone(ctx)
		req.Header = req.Header.Clone()
		req.Header.Del("Cookie")
		req.Header.Set("Authorization", "Bearer "+input.Token)
		select {
		case a.gateway.authSlots <- struct{}{}:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		id, err := a.gateway.auth(ctx, req)
		<-a.gateway.authSlots
		if err != nil {
			var upstream *auth.UpstreamError
			if errors.Is(err, auth.ErrUnauthorized) || (errors.As(err, &upstream) && upstream.Status < 500 && upstream.Status != 429) {
				return nil, auth.ErrUnauthorized
			}
			return nil, errApplicationBusy
		}
		if id.UserID == "" || id.UserID != input.UserID || sessioncap.SessionID(id.UserID) != "" {
			return nil, auth.ErrUnauthorized
		}
		if u.identity.UserID != "" {
			if u.identity.UserID != id.UserID {
				return nil, errors.New("绑定用户不一致")
			}
			if u.token != input.Token {
				a.clearUser(frame.User, u)
			}
		}
		u.identity = id
		u.token = input.Token
		return map[string]any{"user_id": id.UserID}, nil
	}
	if u.identity.UserID == "" || u.token == "" {
		return nil, errors.New("用户尚未绑定")
	}
	switch frame.Method {
	case "user/unbind":
		return map[string]bool{"ok": true}, nil
	case "socket/connect":
		if u.peer != nil && !u.peer.writable() {
			u.peer = nil
		}
		if u.peer == nil {
			sid := "app-" + uuid.NewString()
			peerCtx, stop := context.WithCancel(a.ctx)
			p := &peer{ctx: peerCtx, cancel: stop}
			transport := &applicationPeer{app: a, user: frame.User, sid: sid, joined: map[string]bool{sid: true}}
			p.transport = transport
			transport.peer = p
			// Install the peer under the user lock before writing its lease.
			// Physical close cancels a.ctx before waiting for this lock.
			u.peer = p
			if err := a.gateway.attachPeer(a.request, u.identity, p, sid); err != nil {
				u.peer = nil
				return nil, errApplicationBusy
			}
			if a.gateway.stopping.Load() {
				u.peer = nil
				p.close()
				return nil, errors.New("服务正在关闭")
			}
			if ctx.Err() != nil {
				u.peer = nil
				p.close()
				return nil, ctx.Err()
			}
		}
		return map[string]any{"sid": u.peer.identity.SocketID}, nil
	case "socket/disconnect":
		if u.peer != nil {
			u.peer.close()
			u.peer = nil
		}
		return map[string]bool{"ok": true}, nil
	case "tool/register":
		var input struct {
			Handle     string      `json:"handle"`
			Provider   string      `json:"providerId"`
			Capability string      `json:"capability"`
			Tools      []*mcp.Tool `json:"tools"`
		}
		if json.Unmarshal(frame.Params, &input) != nil || !apprpc.ValidProvider(input.Handle) {
			return nil, errors.New("工具来源无效")
		}
		a.mu.Lock()
		owner := a.providers[input.Handle]
		if owner != "" && owner != frame.User {
			a.mu.Unlock()
			return nil, errors.New("工具来源不属于此用户")
		}
		a.providers[input.Handle] = frame.User
		a.mu.Unlock()
		if err := a.rpc.Register(ctx, input.Handle, u.identity.UserID, input.Provider, input.Capability, input.Tools); err != nil {
			a.mu.Lock()
			delete(a.providers, input.Handle)
			a.mu.Unlock()
			return nil, err
		}
		return map[string]bool{"registered": true}, nil
	case "tool/unregister":
		var input struct {
			Handle string `json:"handle"`
		}
		if json.Unmarshal(frame.Params, &input) != nil {
			return nil, errors.New("工具来源无效")
		}
		a.mu.Lock()
		owner := a.providers[input.Handle]
		a.mu.Unlock()
		if owner != frame.User {
			return nil, errors.New("工具来源不属于此用户")
		}
		a.rpc.Unregister(input.Handle)
		a.mu.Lock()
		delete(a.providers, input.Handle)
		a.mu.Unlock()
		return map[string]bool{"ok": true}, nil
	default:
		return nil, errors.New("不支持的应用操作")
	}
}
func (a *applicationConnection) clearUser(user string, u *applicationUser) {
	if u.peer != nil {
		u.peer.close()
		u.peer = nil
	}
	a.mu.Lock()
	handles := []string{}
	for handle, owner := range a.providers {
		if owner == user {
			handles = append(handles, handle)
		}
	}
	a.mu.Unlock()
	for _, handle := range handles {
		a.rpc.Unregister(handle)
		a.mu.Lock()
		delete(a.providers, handle)
		a.mu.Unlock()
		_ = a.send(applicationFrame{Method: "tool/closed", User: user, Handle: handle})
	}
}
func (a *applicationConnection) close() {
	a.cancel()
	_ = a.conn.Close()
	a.mu.Lock()
	users := make([]*applicationUser, 0, len(a.users))
	for _, u := range a.users {
		users = append(users, u)
	}
	acks := a.acks
	a.acks = map[string]*applicationAck{}
	a.mu.Unlock()
	for _, u := range users {
		u.mu.Lock()
		if u.peer != nil {
			u.peer.close()
			u.peer = nil
		}
		u.mu.Unlock()
	}
	for _, ack := range acks {
		ack.timer.Stop()
		ack.callback(nil, errors.New("应用连接已关闭"))
	}
	if a.rpc != nil {
		a.rpc.Close()
	}
}

type applicationPeer struct {
	app       *applicationConnection
	user, sid string
	peer      *peer
	mu        sync.Mutex
	joined    map[string]bool
	closed    bool
}

func (p *applicationPeer) emit(event string, args []any, timeout time.Duration) error {
	p.mu.Lock()
	closed := p.closed
	p.mu.Unlock()
	if closed {
		return errors.New("用户事件连接已关闭")
	}
	frame := applicationFrame{User: p.user, Event: event}
	if len(args) > 0 {
		if ack, ok := args[len(args)-1].(socket.Ack); ok {
			args = args[:len(args)-1]
			frame.AckID = uuid.NewString()
			if timeout == 0 {
				timeout = 30 * time.Second
			}
			id := frame.AckID
			pending := &applicationAck{user: p.user, callback: ack}
			p.app.mu.Lock()
			pending.timer = time.AfterFunc(timeout, func() {
				p.app.mu.Lock()
				if p.app.acks[id] != pending {
					p.app.mu.Unlock()
					return
				}
				delete(p.app.acks, id)
				p.app.mu.Unlock()
				ack(nil, context.DeadlineExceeded)
			})
			p.app.acks[id] = pending
			p.app.mu.Unlock()
		}
	}
	value := encode(args)
	frame.Args = &value
	if event == "turn:events" {
		return p.app.sendRunner(frame)
	}
	return p.app.send(frame)
}
func (p *applicationPeer) close() {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.closed = true
	p.joined = map[string]bool{}
	p.mu.Unlock()
	p.app.mu.Lock()
	pending := []*applicationAck{}
	for id, ack := range p.app.acks {
		if ack.user == p.user {
			delete(p.app.acks, id)
			pending = append(pending, ack)
		}
	}
	p.app.mu.Unlock()
	for _, ack := range pending {
		ack.timer.Stop()
		ack.callback(nil, errors.New("用户事件连接已关闭"))
	}
	_ = p.app.send(applicationFrame{Method: "socket/closed", User: p.user})
	p.app.gateway.detachPeer(p.sid, p.peer)
}
func (p *applicationPeer) writable() bool {
	p.mu.Lock()
	closed := p.closed
	p.mu.Unlock()
	return !closed && p.app.ctx.Err() == nil && p.app.bytes.Load() < 8<<20
}
func (p *applicationPeer) rooms() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := []string{}
	for room := range p.joined {
		out = append(out, room)
	}
	return out
}
func (p *applicationPeer) join(room string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.closed {
		p.joined[room] = true
	}
}
func (p *applicationPeer) leave(room string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.joined, room)
}

// ApplicationStats counts physical application transports and authenticated user peers.
func (g *Gateway) ApplicationStats() (connections, users int) {
	g.mu.RLock()
	defer g.mu.RUnlock()
	connections = len(g.applications)
	for app := range g.applications {
		app.mu.Lock()
		users += len(app.users)
		app.mu.Unlock()
	}
	return
}

// CloseApplicationConnections drains application transports; SDKs restore their own bindings.
func (g *Gateway) CloseApplicationConnections() {
	g.mu.RLock()
	defer g.mu.RUnlock()
	for app := range g.applications {
		app.cancel()
		_ = app.conn.Close()
	}
}
