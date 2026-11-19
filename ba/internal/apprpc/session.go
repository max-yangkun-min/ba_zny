package apprpc

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/redis/go-redis/v9"
)

type registration struct {
	handle, route, key string
	ctx                context.Context
	cancel             context.CancelFunc
	slots              chan struct{}
}

// Session shares a Redis subscription connection and lease refresh across tool sources.
// The caller authenticates each user before Register; handles are local to this transport.
type Session struct {
	gateway       *Gateway
	ctx           context.Context
	cancel        context.CancelFunc
	peer          *peer
	sub           *redis.PubSub
	send          func(string, Message) error
	once          sync.Once
	operations    sync.Mutex
	mu            sync.Mutex
	registrations map[string]*registration
	routes        map[string]*registration
	subscribing   map[string]chan struct{}
	owners        map[string]string
	cancels       map[string]context.CancelFunc
}

func (g *Gateway) NewSession(send func(string, Message) error) (*Session, error) {
	ctx, cancel := context.WithCancel(g.ctx)
	sub := g.redis.Subscribe(ctx, prefix+"route:"+uuid.NewString())
	if _, err := sub.Receive(ctx); err != nil {
		cancel()
		_ = sub.Close()
		return nil, err
	}
	s := &Session{gateway: g, ctx: ctx, cancel: cancel, sub: sub, send: send, registrations: map[string]*registration{}, routes: map[string]*registration{}, subscribing: map[string]chan struct{}{}, owners: map[string]string{}, cancels: map[string]context.CancelFunc{}}
	s.peer = &peer{cancel: cancel, pending: map[string]chan Message{}, done: make(chan struct{}), send: func(m Message) error {
		id := m.ID
		if m.Method == "notifications/cancelled" {
			var notice struct {
				RequestID string `json:"requestId"`
			}
			_ = json.Unmarshal(m.Params, &notice)
			id = notice.RequestID
		}
		s.mu.Lock()
		handle, ok := s.owners[id]
		s.mu.Unlock()
		if !ok {
			return ErrOffline
		}
		return send(handle, m)
	}}
	g.mu.Lock()
	g.sessions[s] = true
	g.mu.Unlock()
	go s.relay()
	go s.heartbeat()
	go func() { <-ctx.Done(); s.Close() }()
	return s, nil
}

// Definitions survive a brief disconnect but never grant a live route.
var registerSource = redis.NewScript(`if redis.call('EXISTS',KEYS[1])==1 then return 0 end redis.call('SET',KEYS[1],ARGV[1],'EX',ARGV[2]) if ARGV[3]~='' then redis.call('SET',KEYS[2],ARGV[3],'EX',ARGV[2]*4) else redis.call('DEL',KEYS[2]) end return 1`)

func (s *Session) Register(ctx context.Context, handle, user, provider, capability string, tools []*mcp.Tool) error {
	if handle == "" || user == "" || !ValidProvider(provider) || len(capability) < 16 || len(capability) > 4096 {
		return errors.New("应用工具来源无效")
	}
	s.operations.Lock()
	defer s.operations.Unlock()
	if s.ctx.Err() != nil {
		return ErrOffline
	}
	if len(tools) > 256 {
		return errors.New("应用工具数量超过上限")
	}
	registry := key(user, provider, capability)
	// Each handle and user/provider/capability source has one owner.
	s.mu.Lock()
	for _, item := range s.registrations {
		if item.handle == handle || item.key == registry {
			s.mu.Unlock()
			return errors.New("该应用来源已有连接，请先关闭旧来源")
		}
	}
	s.mu.Unlock()
	route := uuid.NewString()
	encoded, err := json.Marshal(mcp.ListToolsResult{Tools: tools})
	if err != nil || len(encoded) > 2<<20 {
		return errors.New("应用工具定义不可用或超过上限")
	}
	channel := prefix + "route:" + route
	ready := make(chan struct{})
	s.mu.Lock()
	s.subscribing[channel] = ready
	s.mu.Unlock()
	defer func() { s.mu.Lock(); delete(s.subscribing, channel); s.mu.Unlock() }()
	if err := s.sub.Subscribe(ctx, channel); err != nil {
		return err
	}
	select {
	case <-ready:
	case <-ctx.Done():
		_ = s.sub.Unsubscribe(s.ctx, channel)
		return ctx.Err()
	case <-s.ctx.Done():
		return ErrOffline
	}
	callCtx, cancel := context.WithCancel(s.ctx)
	item := &registration{handle: handle, route: route, key: registry, ctx: callCtx, cancel: cancel, slots: make(chan struct{}, 32)}
	s.mu.Lock()
	s.registrations[handle] = item
	s.routes[channel] = item
	s.mu.Unlock()
	// Install the local route before publishing its registry key to other gateways.
	catalog := ""
	if tools != nil {
		catalog = string(encoded)
	}
	ok, err := registerSource.Run(ctx, s.gateway.redis, []string{registry, registry + ":catalog"}, route, int(lease.Seconds()), catalog).Int()
	if err != nil || ok != 1 {
		s.unregister(item)
		return errors.New("该应用来源已有连接，请等待旧连接关闭后重试")
	}
	return nil
}
func (s *Session) unregister(item *registration) {
	s.mu.Lock()
	delete(s.registrations, item.handle)
	delete(s.routes, prefix+"route:"+item.route)
	s.mu.Unlock()
	item.cancel()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	_ = release.Run(ctx, s.gateway.redis, []string{item.key}, item.route).Err()
	_ = s.sub.Unsubscribe(ctx, prefix+"route:"+item.route)
}
func (s *Session) Unregister(handle string) {
	s.operations.Lock()
	defer s.operations.Unlock()
	s.mu.Lock()
	item := s.registrations[handle]
	s.mu.Unlock()
	if item != nil {
		s.unregister(item)
	}
}
func (s *Session) Receive(handle string, m Message) {
	if m.JSONRPC != "2.0" || m.ID == "" || m.Method != "" {
		return
	}
	s.mu.Lock()
	owner := s.owners[m.ID]
	s.mu.Unlock()
	if owner != handle {
		return
	}
	s.peer.mu.Lock()
	ch := s.peer.pending[m.ID]
	s.peer.mu.Unlock()
	if ch != nil {
		select {
		case ch <- m:
		default:
		}
	}
}
func (s *Session) relay() {
	for event := range s.sub.ChannelWithSubscriptions() {
		switch event := event.(type) {
		case *redis.Subscription:
			if event.Kind == "subscribe" {
				s.mu.Lock()
				if ready := s.subscribing[event.Channel]; ready != nil {
					delete(s.subscribing, event.Channel)
					close(ready)
				}
				s.mu.Unlock()
			}
		case *redis.Message:
			s.mu.Lock()
			item := s.routes[event.Channel]
			s.mu.Unlock()
			if item == nil {
				continue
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
				s.mu.Lock()
				if s.owners[notice.RequestID] == item.handle {
					if cancel := s.cancels[notice.RequestID]; cancel != nil {
						cancel()
					}
				}
				s.mu.Unlock()
				continue
			}
			if input.Message.ID == "" || input.Reply != prefix+"reply:"+input.Message.ID || (input.Message.Method != "tools/list" && input.Message.Method != "tools/call" && input.Message.Method != "context/read") {
				continue
			}
			select {
			case item.slots <- struct{}{}:
			default:
				s.publish(input, Message{JSONRPC: "2.0", ID: input.Message.ID, Error: &RPCError{-32003, "应用工具调用繁忙"}})
				continue
			}
			ctx, cancel := context.WithDeadline(item.ctx, time.UnixMilli(input.Deadline))
			s.mu.Lock()
			s.owners[input.Message.ID] = item.handle
			s.cancels[input.Message.ID] = cancel
			s.mu.Unlock()
			go func(item *registration, input relay) {
				defer func() {
					cancel()
					<-item.slots
					s.mu.Lock()
					delete(s.owners, input.Message.ID)
					delete(s.cancels, input.Message.ID)
					s.mu.Unlock()
				}()
				s.publish(input, s.peer.call(ctx, input.Message))
			}(item, input)
		}
	}
	s.cancel()
}
func (s *Session) publish(input relay, m Message) {
	raw, _ := json.Marshal(m)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	_ = s.gateway.redis.Publish(ctx, input.Reply, raw).Err()
}

var renewMany = redis.NewScript(`local lost={} for i,key in ipairs(KEYS) do if redis.call('GET',key)==ARGV[i+1] then redis.call('EXPIRE',key,ARGV[1]) redis.call('EXPIRE',key..':catalog',ARGV[1]*4) else table.insert(lost,key) end end return lost`)

func (s *Session) heartbeat() {
	tick := time.NewTicker(15 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-tick.C:
			s.operations.Lock()
			s.mu.Lock()
			items := make([]*registration, 0, len(s.registrations))
			for _, item := range s.registrations {
				items = append(items, item)
			}
			s.mu.Unlock()
			keys := []string{}
			args := []any{int(lease.Seconds())}
			for _, item := range items {
				keys = append(keys, item.key)
				args = append(args, item.route)
			}
			if len(keys) > 0 {
				ctx, cancel := context.WithTimeout(s.ctx, 3*time.Second)
				lost, err := renewMany.Run(ctx, s.gateway.redis, keys, args...).StringSlice()
				cancel()
				if err != nil {
					s.operations.Unlock()
					s.cancel()
					return
				}
				for _, key := range lost {
					for _, item := range items {
						if item.key == key {
							s.unregister(item)
							_ = s.send(item.handle, Message{JSONRPC: "2.0", Method: "provider/closed"})
						}
					}
				}
			}
			s.operations.Unlock()
		}
	}
}

// Done closes when routing can no longer serve its registered sources.
func (s *Session) Done() <-chan struct{} { return s.ctx.Done() }

func (s *Session) Close() {
	s.once.Do(func() {
		s.cancel()
		s.peer.close()
		s.operations.Lock()
		s.mu.Lock()
		items := make([]*registration, 0, len(s.registrations))
		for _, item := range s.registrations {
			items = append(items, item)
		}
		s.mu.Unlock()
		for _, item := range items {
			s.unregister(item)
		}
		_ = s.sub.Close()
		s.operations.Unlock()
		s.gateway.mu.Lock()
		delete(s.gateway.sessions, s)
		s.gateway.mu.Unlock()
	})
}

// ConnectionStats reports the physical routing sessions and logical tool sources.
func (g *Gateway) ConnectionStats() (connections, providers int) {
	g.mu.Lock()
	sessions := make([]*Session, 0, len(g.sessions))
	for s := range g.sessions {
		sessions = append(sessions, s)
	}
	g.mu.Unlock()
	for _, s := range sessions {
		s.mu.Lock()
		providers += len(s.registrations)
		s.mu.Unlock()
	}
	return len(sessions), providers
}
