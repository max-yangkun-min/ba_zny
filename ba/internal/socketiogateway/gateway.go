package socketiogateway

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"github.com/blade-hq/blade-agent/ba/internal/runnerstream"
	"github.com/blade-hq/blade-agent/ba/internal/sessioncap"
	"github.com/redis/go-redis/v9"
	"github.com/zishang520/socket.io/parsers/engine/v3/packet"
	"github.com/zishang520/socket.io/servers/socket/v3"
	"github.com/zishang520/socket.io/v3/pkg/types"
)

const prefix = "blade:socket:"
const lease = 30 * time.Second

var Events = []string{"chat:send", "chat:stop", "chat:compact", "chat:model", "chat:append", "chat:queue:list", "chat:queue:request", "chat:queue:update", "chat:queue:reorder", "chat:queue:cancel", "chat:queue:deliver", "chat:queue:resume", "session:subscribe", "session:subscribe_batch", "session:unsubscribe", "gis.event.analysis.request", "asr:start", "asr:audio", "asr:stop", "room:subscribe", "room:unsubscribe", "room:heartbeat", "agent-board:project:subscribe", "agent-board:project:unsubscribe"}

type Identity struct {
	VerifyBrowserLogin func(context.Context) error `json:"-"`
	TrustedOwner       bool                        `json:"-"`
	SocketID           string                      `json:"-"`
	UserID             string                      `json:"user_id"`
	Username           string                      `json:"username"`
	Name               string                      `json:"name"`
	Token              string                      `json:"token"`
	RegistryToken      string                      `json:"-"`
	AccessHost         json.RawMessage             `json:"-"`
}
type Authenticate func(context.Context, *http.Request) (Identity, error)

// Nil membership means an ordinary transport room with no additional ACL.
type RoomMembers func(context.Context, string) (map[string]bool, error)
type peer struct {
	login           *browserLogin
	socket          *socket.Socket
	transport       peerTransport
	worker, user    string
	identity        Identity
	generation      atomic.Value
	deliveryPending sync.Map
	runnerWrite     sync.Mutex
	rawWarning      bool
	lifetime        time.Time
	counters        *transportCounters
}
type Gateway struct {
	ctx          context.Context
	cancel       context.CancelFunc
	io           *socket.Server
	redis        *redis.Client
	reader       *redis.Client
	http         *http.Client
	auth         Authenticate
	roomMembers  RoomMembers
	key          []byte
	workers      []string
	instance     string
	mu           sync.RWMutex
	peers        map[string]*peer
	applications map[*applicationConnection]bool
	authSlots    chan struct{}
	jobs         chan struct{}
	controls     chan struct{}
	userJobs     map[string]int
	sequence     atomic.Uint64
	nextWorker   atomic.Uint64
	wg           sync.WaitGroup
	stopping     atomic.Bool
	closeOnce    sync.Once
	runner       *runnerstream.Manager

	runnerAccess        runnerstream.Access
	subscriptionRunning func(context.Context, string, runnerstream.Source) (running, rebuilt bool, err error)
	business            map[string]BusinessHandler
}

func newSocketServer() *socket.Server {
	opts := socket.DefaultServerOptions()
	opts.SetPingInterval(60 * time.Second)
	opts.SetPingTimeout(180 * time.Second)
	opts.SetIdleTimeout(0)
	opts.SetMaxHttpBufferSize(1000000)
	opts.SetCors(&types.Cors{Origin: "*", Credentials: true})
	return socket.NewServer(nil, opts)
}

func New(ctx context.Context, options *redis.Options, workers []string, key []byte, authenticate Authenticate, roomMembers RoomMembers) (*Gateway, error) {
	if len(workers) == 0 {
		return nil, errors.New("socket business workers missing")
	}
	ctx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	id := make([]byte, 16)
	if _, err := rand.Read(id); err != nil {
		cancel()
		return nil, err
	}
	readerOptions := *options
	readerOptions.PoolSize = 1
	readerOptions.MinIdleConns = 0
	g := &Gateway{ctx: ctx, cancel: cancel, redis: redis.NewClient(options), reader: redis.NewClient(&readerOptions), http: &http.Client{Transport: &http.Transport{MaxIdleConns: 64, MaxIdleConnsPerHost: 16, IdleConnTimeout: 60 * time.Second}}, auth: authenticate, roomMembers: roomMembers, key: key, workers: workers, instance: hex.EncodeToString(id), peers: map[string]*peer{}, applications: map[*applicationConnection]bool{}, authSlots: make(chan struct{}, 64), jobs: make(chan struct{}, 128), controls: make(chan struct{}, 8), userJobs: map[string]int{}}
	g.io = newSocketServer()
	after, err := g.redis.Get(ctx, prefix+"tail").Result()
	if err != nil && err != redis.Nil {
		g.Close()
		return nil, err
	}
	if after == "" {
		after = "0-0"
	}
	if err := g.redis.Set(ctx, prefix+"instance:"+g.instance, "1", lease).Err(); err != nil {
		g.Close()
		return nil, err
	}
	g.io.Use(g.authenticate)
	g.io.On("connection", g.connection)
	g.wg.Add(2)
	go func() { defer g.wg.Done(); g.relay(after) }()
	go func() { defer g.wg.Done(); g.heartbeat() }()
	return g, nil
}
func (g *Gateway) Handler() http.Handler { return g.io.ServeHandler(nil) }
func (g *Gateway) call(ctx context.Context, worker, op string, body any, out any) (err error) {
	stage, status := "request_encode", 0
	defer func() {
		if err != nil {
			err = &workerCallError{stage: stage, worker: worker, op: op, status: status, cause: err}
		}
	}()
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}
	stage = "request_build"
	req, err := http.NewRequestWithContext(ctx, "POST", worker+"/api/internal/socket/"+op, bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", serviceauth.Bearer(g.key))
	req.Header.Set("Content-Type", "application/json")
	if op == "begin" {
		if b, ok := body.(map[string]any); ok {
			if id, ok := b["request_id"].(string); ok && id != "" {
				req.Header.Set("Idempotency-Key", id)
			}
		}
	}
	stage = "worker_http"
	resp, err := g.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	status = resp.StatusCode
	if status != 200 {
		stage = "worker_status"
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("socket business status %d", resp.StatusCode)
	}
	stage = "response_json"
	return json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(out)
}
func (g *Gateway) authenticate(s *socket.Socket, next func(*socket.ExtendedError)) {
	fail := func(err error) {
		log.Printf("socketio authenticate failed: %v", err)
		code := "auth_busy"
		status := 429
		message := "服务正在恢复，请稍后重试。"
		var upstream *auth.UpstreamError
		if errors.As(err, &upstream) && upstream.Status < 500 && upstream.Status != 429 {
			code = "unauthorized"
			status = upstream.Status
			message = "登录状态已失效，请重新登录。"
		}
		next(socket.NewExtendedError(message, map[string]any{"code": code, "status": status, "retry_after": 1}))
	}
	select {
	case g.authSlots <- struct{}{}:
		defer func() { <-g.authSlots }()
	case <-time.After(20 * time.Second):
		fail(errors.New("authentication busy"))
		return
	}
	if g.stopping.Load() {
		fail(errors.New("gateway stopping"))
		return
	}
	req := s.Request().Request()
	if req == nil {
		fail(errors.New("missing handshake"))
		return
	}
	req = req.Clone(g.ctx)
	req.Header = s.Handshake().Headers.Header().Clone()
	selected := auth.SelectCredential(req, "", false)
	if selected.Source != auth.BearerSource {
		if token, exists := s.Handshake().Auth["token"]; exists {
			text, _ := token.(string)
			req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(text))
		}
	}
	ctx, cancel := context.WithTimeout(g.ctx, auth.AuthenticationBudget)
	identity, err := g.auth(ctx, req)
	cancel()
	if err != nil {
		fail(err)
		return
	}
	sid := string(s.Id())
	var pending atomic.Int64
	size := func(frame *packet.Packet) int64 {
		if b, ok := frame.Data.(interface{ Len() int }); ok {
			return int64(b.Len())
		}
		return 0
	}
	s.Conn().On("packetCreate", func(args ...any) {
		if pending.Add(size(args[0].(*packet.Packet))) > 8<<20 {
			go s.Conn().Close(true)
		}
	})
	s.Conn().On("flush", func(args ...any) {
		for _, frame := range args[0].([]*packet.Packet) {
			pending.Add(-size(frame))
		}
	})
	p := &peer{socket: s, lifetime: time.Now(), counters: &transportCounters{}}
	if identity.VerifyBrowserLogin != nil {
		p.login = &browserLogin{verify: identity.VerifyBrowserLogin, next: time.Now().Add(time.Second)}
	}
	if err := g.attachPeer(req, identity, p, sid); err != nil {
		fail(err)
		return
	}
	s.SetData(p)
	next(nil)
}
func (g *Gateway) attachPeer(req *http.Request, identity Identity, p *peer, sid string) error {
	identity.SocketID = sid
	firstWorker := int((g.nextWorker.Add(1) - 1) % uint64(len(g.workers)))
	worker := g.workers[firstWorker]
	p.worker = worker
	p.user = identity.UserID
	p.identity = identity
	g.mu.Lock()
	g.peers[sid] = p
	g.mu.Unlock()
	cleanup := func() {
		g.mu.Lock()
		delete(g.peers, sid)
		g.mu.Unlock()
		g.redis.Del(context.Background(), prefix+"sid:"+sid, prefix+"workers:"+sid)
	}
	if err := g.register(g.ctx, sid, p); err != nil {
		cleanup()
		return err
	}
	body := map[string]any{"sid": sid, "event": "connect", "args": encode([]any{map[string]any{"blade_identity": map[string]any{"user_id": identity.UserID, "username": identity.Username, "name": identity.Name, "token": identity.Token}, "HTTP_HOST": req.Host, "HTTP_X_FORWARDED_HOST": req.Header.Get("X-Forwarded-Host"), "HTTP_X_FORWARDED_PROTO": req.Header.Get("X-Forwarded-Proto")}, nil})}
	ctx, cancel := context.WithTimeout(g.ctx, 5*time.Second)
	var result struct {
		Generation string         `json:"generation"`
		Session    map[string]any `json:"session"`
	}
	var err error
	for offset := range g.workers {
		worker = g.workers[(firstWorker+offset)%len(g.workers)]
		p.worker = worker
		err = g.call(ctx, worker, "connect", body, &result)
		if err == nil || !workerDialFailed(err) {
			break
		}
	}
	cancel()
	if err != nil {
		cleanup()
		go g.disconnectBusiness(sid, worker)
		return err
	}
	p.generation.Store(result.Generation)
	p.identity.RegistryToken, _ = result.Session["registry_token"].(string)
	if host := result.Session["access_host"]; host != nil {
		p.identity.AccessHost, _ = json.Marshal(host)
	}
	return nil
}
func (g *Gateway) register(ctx context.Context, sid string, p *peer) error {
	record, _ := json.Marshal(map[string]string{"instance": g.instance, "user_id": p.user, "worker": p.worker})
	return g.redis.Set(ctx, prefix+"sid:"+sid, record, lease).Err()
}
func (g *Gateway) connection(a ...any) {
	s := a[0].(*socket.Socket)
	p := s.Data().(*peer)
	sid := string(s.Id())
	for _, event := range Events {
		event := event
		s.On(event, func(args ...any) {
			var ack socket.Ack
			if len(args) > 0 {
				ack, _ = args[len(args)-1].(socket.Ack)
				if ack != nil {
					args = args[:len(args)-1]
				}
			}
			g.dispatch(p, sid, event, args, ack)
		})
	}
	s.On("disconnect", func(...any) { g.detachPeer(sid, p) })
	// Transport teardown carries the reason the client never reports back. The
	// engine socket outlives the namespace socket, so the listener must read the
	// shared counters instead of the namespace events.
	s.Conn().On("close", func(args ...any) {
		reason, description := "", any(nil)
		if len(args) > 0 {
			reason = fmt.Sprint(args[0])
		}
		if len(args) > 1 {
			description = args[1]
		}
		logSocketClosed(sid, p, reason, description)
	})
	s.Conn().On("packetCreate", func(args ...any) {
		if len(args) == 0 {
			return
		}
		if frame, ok := args[0].(*packet.Packet); ok {
			size := frameSize(frame)
			p.counters.observeCreated(size)
			if size > maxLoggedFrame {
				log.Printf("socket_large_frame sid=%q user=%q direction=%q bytes=%d", sid, p.user, "outbound", size)
			}
		}
	})
	s.Conn().On("packet", func(args ...any) {
		if len(args) == 0 {
			return
		}
		if frame, ok := args[0].(*packet.Packet); ok {
			if frame.Type == packet.PONG {
				_ = g.checkBrowserLogin(p)
			}
			size := int(frameSize(frame))
			p.counters.observeInbound(size)
			if int64(size) > maxLoggedFrame {
				log.Printf("socket_large_frame sid=%q user=%q direction=%q bytes=%d", sid, p.user, "inbound", size)
			}
		}
	})
	s.Conn().On("flush", func(args ...any) {
		if len(args) == 0 {
			return
		}
		frames, ok := args[0].([]*packet.Packet)
		if !ok {
			return
		}
		var total int64
		for _, frame := range frames {
			total += frameSize(frame)
		}
		p.counters.observeFlushed(total)
	})
}

// frameSize includes the engine.io type byte so a logged size matches the
// websocket payload. The gateway's read limit is inbound only (it rejects client
// frames above 1 MB), so callers must keep the direction explicit.
func frameSize(frame *packet.Packet) int64 {
	if frame == nil {
		return 0
	}
	if b, ok := frame.Data.(interface{ Len() int }); ok {
		return int64(b.Len()) + 1
	}
	return 1
}

func (g *Gateway) dispatch(p *peer, sid, event string, args []any, ack socket.Ack) {
	started := time.Now()
	stage := "stopping"
	legacyAppendError := func(value any) {
		data, ok := value.(map[string]any)
		if !ok || data["status"] == "ok" {
			return
		}
		message, _ := data["message"].(string)
		if message == "" {
			message = "无法提交追加消息，请查看当前会话状态。"
		}
		_ = p.emit("system:error", map[string]any{
			"session_id": sessionID(event, args), "message": message, "code": data["code"],
		})
	}
	reply := func(v []any, err error) {
		if err != nil {
			g.logFailure(event, sid, sessionID(event, args), stage, started, err)
			v = []any{map[string]any{"ok": false, "status": "error", "code": "service_unavailable", "message": "本次操作结果暂时无法确认，请查看当前状态。"}}
		}
		if ack != nil {
			ack(v, nil)
		} else if event == "chat:append" && p.socket != nil && len(v) > 0 {
			legacyAppendError(v[0])
		} else if err != nil {
			_ = p.emit("system:error", v[0])
		}
	}
	if g.stopping.Load() {
		reply(nil, errors.New("stopping"))
		return
	}
	if id := sessioncap.SessionID(p.user); id != "" && !anonymousEventAllowed(event, args, id) {
		reply([]any{map[string]any{"ok": false, "status": "error", "code": "access_denied", "message": "会话链接只允许访问对应的匿名会话"}}, nil)
		return
	}
	stage = "browser_login"
	if err := g.checkBrowserLogin(p); err != nil {
		if !loginRejected(err) {
			reply(nil, err)
		}
		return
	}
	stage = "admission"
	release, admitted := g.admit(p.user, event)
	if !admitted {
		reply(nil, errors.New("business busy"))
		return
	}
	budget := 30 * time.Second
	if event == "chat:send" || event == "chat:compact" {
		budget = 120 * time.Second
	}
	if strings.HasPrefix(event, "chat:queue:") || event == "chat:append" {
		budget = 10 * time.Second
	}
	if strings.HasPrefix(event, "session:") {
		budget = 5 * time.Second
	}
	ctx, cancel := context.WithTimeout(g.ctx, budget)
	if handler := g.business[event]; handler != nil {
		if event == "chat:append" && p.socket != nil {
			ctx = context.WithValue(ctx, publicSocketEventKey{}, true)
		}
		stage = "business_handler"
		value, err := handler(ctx, p.identity, args)
		if !errors.Is(err, ErrPythonBusiness) {
			complete := func(value any, err error) {
				defer cancel()
				defer release()
				var upstream *auth.UpstreamError
				if errors.As(err, &upstream) && upstream.Status == http.StatusForbidden {
					message := "证书校验失败：证书无效或已过期"
					if event != "chat:append" || p.socket == nil || ack != nil {
						_ = p.emit("system:error", map[string]any{"session_id": sessionID(event, args), "message": message})
					}
					reply([]any{map[string]any{"status": "error", "message": message}}, nil)
					return
				}
				reply([]any{value}, err)
			}
			if pending, ok := value.(PendingBusiness); ok && err == nil {
				g.wg.Add(1)
				go func() { defer g.wg.Done(); value, err := pending.Wait(); complete(value, err) }()
			} else {
				complete(value, err)
			}
			return
		}
	}
	body := map[string]any{"sid": sid, "event": event, "args": encode(args), "request_id": fmt.Sprintf("%s-%d", g.instance, g.sequence.Add(1)), "budget": budget.Seconds()}
	finish := func(op string, b any) {
		defer cancel()
		defer release()
		var result wireValue
		err := g.call(ctx, p.worker, op, b, &result)
		if err != nil {
			reply(nil, err)
			return
		}
		stage = "response_wire"
		value, err := decode(result)
		if err != nil {
			reply(nil, err)
			return
		}
		stage = "response_ack"
		values, ok := value.([]any)
		if !ok {
			reply(nil, errors.New("invalid business ACK"))
			return
		}
		reply(values, nil)
	}
	if event == "asr:audio" {
		finish("call", body)
		return
	}
	stage = "worker_begin"
	var accepted map[string]any
	if err := g.call(ctx, p.worker, "begin", body, &accepted); err != nil {
		cancel()
		release()
		reply(nil, err)
		return
	}
	g.wg.Add(1)
	go func() { defer g.wg.Done(); finish("result", map[string]any{"request_id": body["request_id"]}) }()
}
func (g *Gateway) detachPeer(sid string, p *peer) {
	g.mu.Lock()
	delete(g.peers, sid)
	g.mu.Unlock()
	if g.runner != nil {
		g.runner.Unsubscribe(sid, "")
	}
	go func() {
		g.redis.Del(context.Background(), prefix+"sid:"+sid, prefix+"workers:"+sid)
		g.disconnectBusiness(sid, p.worker)
	}()
}
func (g *Gateway) disconnectBusiness(sid, worker string) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var result wireValue
	_ = g.call(ctx, worker, "call", map[string]any{"sid": sid, "event": "disconnect", "args": encode([]any{})}, &result)
}
func (g *Gateway) resync() {
	g.mu.RLock()
	peers := make([]*peer, 0, len(g.peers))
	for _, p := range g.peers {
		peers = append(peers, p)
	}
	g.mu.RUnlock()
	for _, p := range peers {
		p.close()
	}
}
func (g *Gateway) Close() {
	g.closeOnce.Do(func() {
		g.stopping.Store(true)
		g.mu.RLock()
		for app := range g.applications {
			app.cancel()
			_ = app.conn.Close()
		}
		g.mu.RUnlock()
		deadline := time.Now().Add(30 * time.Second)
		for len(g.jobs)+len(g.controls) > 0 && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		g.resync()
		if g.runner != nil {
			g.runner.Close()
		}
		g.cancel()
		g.wg.Wait()
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = g.redis.Del(ctx, prefix+"instance:"+g.instance).Err()
		cancel()
		g.io.Close(nil)
		g.redis.Close()
		g.reader.Close()
		g.http.CloseIdleConnections()
	})
}

func (g *Gateway) admit(user, event string) (func(), bool) {
	pool, limit, key := g.jobs, 20, user
	if event == "chat:stop" || event == "asr:stop" || event == "chat:queue:cancel" {
		pool, limit, key = g.controls, 2, "control:"+user
	}
	g.mu.Lock()
	if g.userJobs[key] >= limit {
		g.mu.Unlock()
		return nil, false
	}
	select {
	case pool <- struct{}{}:
	default:
		g.mu.Unlock()
		return nil, false
	}
	g.userJobs[key]++
	g.mu.Unlock()
	return func() {
		<-pool
		g.mu.Lock()
		g.userJobs[key]--
		if g.userJobs[key] == 0 {
			delete(g.userJobs, key)
		}
		g.mu.Unlock()
	}, true
}

func workerDialFailed(err error) bool {
	var op *net.OpError
	return errors.As(err, &op) && op.Op == "dial"
}
