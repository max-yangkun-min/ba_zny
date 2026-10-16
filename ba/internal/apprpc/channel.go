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
	redis    *redis.Client
	auth     Authenticate
	ctx      context.Context
	cancel   context.CancelFunc
	mu       sync.Mutex
	sessions map[*Session]bool
}

func New(ctx context.Context, options *redis.Options, auth Authenticate) *Gateway {
	ctx, cancel := context.WithCancel(ctx)
	return &Gateway{redis: redis.NewClient(options), auth: auth, ctx: ctx, cancel: cancel, sessions: map[*Session]bool{}}
}
func (g *Gateway) Close() {
	g.cancel()
	g.mu.Lock()
	sessions := make([]*Session, 0, len(g.sessions))
	for s := range g.sessions {
		sessions = append(sessions, s)
	}
	g.mu.Unlock()
	for _, s := range sessions {
		s.Close()
	}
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
	mu      sync.Mutex
	pending map[string]chan Message
	done    chan struct{}
	once    sync.Once
	send    func(Message) error
	cancel  context.CancelFunc
}

func (p *peer) close() {
	p.once.Do(func() {
		p.cancel()
		close(p.done)
	})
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
	if p.send(m) != nil {
		if ctx.Err() != nil {
			return response("应用工具调用已取消或超时，动作可能已执行，请勿盲目重试")
		}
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
		_ = p.send(Message{JSONRPC: "2.0", Method: "notifications/cancelled", Params: params})
		return response("应用工具调用已取消或超时，动作可能已执行，请勿盲目重试")
	}
}

var release = redis.NewScript(`if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end`)

func (g *Gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Origin") != "" {
		http.Error(w, "应用连接仅供后端使用", 403)
		return
	}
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
	defer conn.Close()
	var writeMu sync.Mutex
	session, err := g.NewSession(func(_ string, m Message) error {
		if m.Method == "provider/closed" {
			return conn.Close()
		}
		writeMu.Lock()
		defer writeMu.Unlock()
		_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
		err := conn.WriteJSON(m)
		if err != nil {
			_ = conn.Close()
		}
		return err
	})
	if err != nil {
		return
	}
	defer session.Close()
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
	if first.JSONRPC != "2.0" || first.ID == "" || first.Method != "provider/register" || json.Unmarshal(first.Params, &registration) != nil {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	err = session.Register(ctx, "provider", user, registration.ProviderID, registration.Capability)
	cancel()
	response := Message{JSONRPC: "2.0", ID: first.ID, Result: json.RawMessage(`{"registered":true}`)}
	if err != nil {
		response.Result = nil
		response.Error = &RPCError{-32001, err.Error()}
	}
	writeMu.Lock()
	_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	errWrite := conn.WriteJSON(response)
	writeMu.Unlock()
	if err != nil || errWrite != nil {
		return
	}
	_ = conn.SetReadDeadline(time.Now().Add(lease))
	conn.SetPongHandler(func(string) error { return conn.SetReadDeadline(time.Now().Add(lease)) })
	done := make(chan struct{})
	defer close(done)
	go func() {
		tick := time.NewTicker(15 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-session.ctx.Done():
				_ = conn.Close()
				return
			case <-done:
				return
			case <-tick.C:
				if conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second)) != nil {
					_ = conn.Close()
					return
				}
			}
		}
	}()
	for {
		var message Message
		if conn.ReadJSON(&message) != nil {
			return
		}
		session.Receive("provider", message)
	}
}
