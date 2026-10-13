// Package apprpc routes application tool calls over outbound WebSockets.
package apprpc

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/redis/go-redis/v9"
)

const lease = 45 * time.Second
const prefix = "blade:app-tools:"

var providerName = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)
var ErrOffline = errors.New("应用工具连接不可用，请确认应用已启动")

type Authenticate func(context.Context, *http.Request) (string, error)
type Message struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      string          `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *RPCError       `json:"error,omitempty"`
}
type RPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}
type relay struct {
	Message  Message `json:"message"`
	Reply    string  `json:"reply,omitempty"`
	Deadline int64   `json:"deadline,omitempty"`
}
type Gateway struct {
	redis  *redis.Client
	auth   Authenticate
	ctx    context.Context
	cancel context.CancelFunc
	mu     sync.Mutex
	peers  map[*peer]bool
}

func New(ctx context.Context, options *redis.Options, auth Authenticate) *Gateway {
	ctx, cancel := context.WithCancel(ctx)
	return &Gateway{redis: redis.NewClient(options), auth: auth, ctx: ctx, cancel: cancel, peers: map[*peer]bool{}}
}
func (g *Gateway) Close() {
	g.cancel()
	g.mu.Lock()
	for p := range g.peers {
		p.close()
	}
	g.mu.Unlock()
	_ = g.redis.Close()
}
func ValidProvider(id string) bool { return providerName.MatchString(id) }
func key(user, provider, capability string) string {
	sum := sha256.Sum256([]byte(user + "\x00" + provider + "\x00" + capability))
	return prefix + hex.EncodeToString(sum[:])
}

// Call never retries: publishing may already have caused a business side effect.
func (g *Gateway) Call(ctx context.Context, user, provider, capability, method string, params any, output any) error {
	if user == "" || !ValidProvider(provider) || capability == "" {
		return ErrOffline
	}
	// Callers own their budget. Only unbounded contexts use the existing
	// plugin-tool default; a transport must not shorten an explicit deadline.
	if _, bounded := ctx.Deadline(); !bounded {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, 25*time.Second)
		defer cancel()
	}
	route, err := g.redis.Get(ctx, key(user, provider, capability)).Result()
	if err != nil {
		return ErrOffline
	}
	id := uuid.NewString()
	reply := prefix + "reply:" + id
	sub := g.redis.Subscribe(ctx, reply)
	defer sub.Close()
	if _, err = sub.Receive(ctx); err != nil {
		return ErrOffline
	}
	data, err := json.Marshal(params)
	if err != nil {
		return err
	}
	deadline, _ := ctx.Deadline()
	req := relay{Message: Message{JSONRPC: "2.0", ID: id, Method: method, Params: data}, Reply: reply, Deadline: deadline.UnixMilli()}
	encoded, _ := json.Marshal(req)
	count, err := g.redis.Publish(ctx, prefix+"route:"+route, encoded).Result()
	if err != nil || count != 1 {
		return ErrOffline
	}
	ch := sub.Channel()
	select {
	case <-ctx.Done():
		cancelParams, _ := json.Marshal(map[string]string{"requestId": id})
		notice, _ := json.Marshal(relay{Message: Message{JSONRPC: "2.0", Method: "notifications/cancelled", Params: cancelParams}})
		cleanup, stop := context.WithTimeout(context.Background(), time.Second)
		defer stop()
		_ = g.redis.Publish(cleanup, prefix+"route:"+route, notice).Err()
		return ctx.Err()
	case <-g.ctx.Done():
		return ErrOffline
	case response, ok := <-ch:
		if !ok {
			return ErrOffline
		}
		var wire Message
		if json.Unmarshal([]byte(response.Payload), &wire) != nil || wire.ID != id || wire.JSONRPC != "2.0" {
			return ErrOffline
		}
		if wire.Error != nil {
			return errors.New(wire.Error.Message)
		}
		return json.Unmarshal(wire.Result, output)
	}
}

type peer struct {
	conn    *websocket.Conn
	mu      sync.Mutex
	pending map[string]chan Message
	done    chan struct{}
	once    sync.Once
	writeMu sync.Mutex
}

func (p *peer) close() { p.once.Do(func() { close(p.done); _ = p.conn.Close() }) }
func (p *peer) write(m Message) error {
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	_ = p.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	return p.conn.WriteJSON(m)
}
func (p *peer) call(ctx context.Context, m Message) Message {
	response := func(message string) Message {
		return Message{JSONRPC: "2.0", ID: m.ID, Error: &RPCError{-32000, message}}
	}
	if ctx.Err() != nil {
		return response("应用工具调用已取消或超时")
	}
	ch := make(chan Message, 1)
	p.mu.Lock()
	p.pending[m.ID] = ch
	p.mu.Unlock()
	defer func() { p.mu.Lock(); delete(p.pending, m.ID); p.mu.Unlock() }()
	if p.write(m) != nil {
		p.close()
		return response(ErrOffline.Error())
	}
	select {
	case result := <-ch:
		return result
	case <-p.done:
		return response(ErrOffline.Error())
	case <-ctx.Done():
		params, _ := json.Marshal(map[string]string{"requestId": m.ID})
		_ = p.write(Message{JSONRPC: "2.0", Method: "notifications/cancelled", Params: params})
		return response("应用工具调用已取消或超时，动作可能已执行，请勿盲目重试")
	}
}

var renew = redis.NewScript(`if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('EXPIRE',KEYS[1],ARGV[2]) else return 0 end`)
var release = redis.NewScript(`if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end`)

func (g *Gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// Providers authenticate explicitly; ambient browser cookies never grant tool ownership.
	if r.Header.Get("Origin") != "" {
		http.Error(w, "应用连接仅供后端使用", 403)
		return
	}
	// Native WebSocket clients send credentials in the handshake protocol header.
	// Only the fixed protocol is negotiated; the credential is never echoed.
	var token string
	for _, protocol := range websocket.Subprotocols(r) {
		if strings.HasPrefix(protocol, "blade-bearer.") && len(protocol) <= 16384 {
			decoded, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(protocol, "blade-bearer."))
			if err == nil && len(decoded) <= 8192 {
				token = string(decoded)
			}
		}
	}
	if token == "" || g.auth == nil {
		http.Error(w, "应用连接鉴权失败", http.StatusUnauthorized)
		return
	}
	request := r.Clone(r.Context())
	request.Header = request.Header.Clone()
	request.Header.Del("Cookie")
	request.Header.Set("Authorization", "Bearer "+token)
	authCtx, stop := context.WithTimeout(r.Context(), 10*time.Second)
	user, err := g.auth(authCtx, request)
	stop()
	if err != nil || user == "" {
		http.Error(w, "应用连接鉴权失败", http.StatusUnauthorized)
		return
	}
	conn, err := (&websocket.Upgrader{HandshakeTimeout: 10 * time.Second, Subprotocols: []string{"blade-rpc"}}).Upgrade(w, r, nil)
	if err != nil {
		return
	}
	p := &peer{conn: conn, pending: map[string]chan Message{}, done: make(chan struct{})}
	defer p.close()
	conn.SetReadLimit(4 << 20)
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	var first Message
	if conn.ReadJSON(&first) != nil {
		return
	}
	var registration struct {
		ProviderID string `json:"providerId"`
		Capability string `json:"capability"`
	}
	reject := func(message string) {
		_ = p.write(Message{JSONRPC: "2.0", ID: first.ID, Error: &RPCError{-32001, message}})
	}
	if first.JSONRPC != "2.0" || first.ID == "" || first.Method != "provider/register" || json.Unmarshal(first.Params, &registration) != nil || !ValidProvider(registration.ProviderID) || len(registration.Capability) < 16 || len(registration.Capability) > 4096 {
		reject("应用连接鉴权参数无效")
		return
	}
	route := uuid.NewString()
	registry := key(user, registration.ProviderID, registration.Capability)
	ctx, cancel := context.WithCancel(g.ctx)
	defer cancel()
	sub := g.redis.Subscribe(ctx, prefix+"route:"+route)
	defer sub.Close()
	if _, err = sub.Receive(ctx); err != nil {
		reject("应用连接路由不可用")
		return
	}
	ok, err := g.redis.SetNX(ctx, registry, route, lease).Result()
	if err != nil || !ok {
		reject("该应用来源已有连接，请等待旧连接关闭后重试")
		return
	}
	defer func() {
		cleanup, c := context.WithTimeout(context.Background(), time.Second)
		defer c()
		_ = release.Run(cleanup, g.redis, []string{registry}, route).Err()
	}()
	g.mu.Lock()
	g.peers[p] = true
	g.mu.Unlock()
	defer func() { g.mu.Lock(); delete(g.peers, p); g.mu.Unlock() }()
	_ = conn.SetReadDeadline(time.Now().Add(lease))
	conn.SetPongHandler(func(string) error { return conn.SetReadDeadline(time.Now().Add(lease)) })
	if p.write(Message{JSONRPC: "2.0", ID: first.ID, Result: json.RawMessage(`{"registered":true}`)}) != nil {
		return
	}
	go func() {
		ticker := time.NewTicker(15 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				p.close()
				return
			case <-p.done:
				return
			case <-ticker.C:
				n, e := renew.Run(ctx, g.redis, []string{registry}, route, int(lease.Seconds())).Int()
				if e != nil || n != 1 {
					p.close()
					return
				}
				if conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second)) != nil {
					p.close()
					return
				}
			}
		}
	}()
	// Install cancellation before starting execution, so a subsequent notice cannot race it.
	cancels := map[string]context.CancelFunc{}
	var relayMu sync.Mutex
	slots := make(chan struct{}, 32)
	go func() {
		defer func() {
			relayMu.Lock()
			for _, c := range cancels {
				c()
			}
			relayMu.Unlock()
		}()
		for {
			select {
			case <-ctx.Done():
				return
			case <-p.done:
				return
			case event, ok := <-sub.Channel():
				if !ok {
					p.close()
					return
				}
				var input relay
				if json.Unmarshal([]byte(event.Payload), &input) != nil {
					continue
				}
				if input.Message.Method == "notifications/cancelled" {
					var notice struct {
						RequestID string `json:"requestId"`
					}
					_ = json.Unmarshal(input.Message.Params, &notice)
					relayMu.Lock()
					if c := cancels[notice.RequestID]; c != nil {
						c()
					}
					relayMu.Unlock()
					continue
				}
				if input.Message.ID == "" || input.Reply != prefix+"reply:"+input.Message.ID || (input.Message.Method != "tools/list" && input.Message.Method != "tools/call") {
					continue
				}
				callCtx, c := context.WithDeadline(ctx, time.UnixMilli(input.Deadline))
				select {
				case slots <- struct{}{}:
				default:
					c()
					wire, _ := json.Marshal(Message{JSONRPC: "2.0", ID: input.Message.ID, Error: &RPCError{-32000, "应用工具调用繁忙"}})
					_ = g.redis.Publish(ctx, input.Reply, wire).Err()
					continue
				}
				relayMu.Lock()
				cancels[input.Message.ID] = c
				relayMu.Unlock()
				go func(input relay) {
					defer func() { c(); <-slots; relayMu.Lock(); delete(cancels, input.Message.ID); relayMu.Unlock() }()
					result := p.call(callCtx, input.Message)
					wire, _ := json.Marshal(result)
					publishCtx, done := context.WithTimeout(context.Background(), time.Second)
					defer done()
					_ = g.redis.Publish(publishCtx, input.Reply, wire).Err()
				}(input)
			}
		}
	}()
	for {
		var message Message
		if conn.ReadJSON(&message) != nil {
			return
		}
		if message.JSONRPC != "2.0" || message.ID == "" || message.Method != "" {
			return
		}
		p.mu.Lock()
		ch := p.pending[message.ID]
		p.mu.Unlock()
		if ch != nil {
			select {
			case ch <- message:
			default:
			}
		}
	}
}
