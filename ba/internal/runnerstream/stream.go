package runnerstream

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

type Wire = map[string]any
type Scope struct{ Context, Status, Tokens bool }
type Source interface {
	Refresh(context.Context) (bool, error)
	Read(context.Context, uint64, Scope) ([]Wire, error)
	Project(Wire, Scope) ([]Wire, error)
	State(context.Context) (Wire, error)
}
type Access func(context.Context, string, string) (string, error)
type Send func(context.Context, string, string, []Wire, bool, func(bool)) error
type Factory func(string) Source

type Manager struct {
	ctx      context.Context
	cancel   context.CancelFunc
	redis    *redis.Client
	notify   *redis.Client
	factory  Factory
	access   Access
	send     Send
	drop     func(string)
	mu       sync.Mutex
	sessions map[string]*session
	wg       sync.WaitGroup
}

// SubscribeOptions binds installation and delivery to the actor command.
type SubscribeOptions struct {
	Slots   chan struct{}
	Prepare func(context.Context, Source) (rebuilt bool, err error)
	Send    Send
}

type command struct {
	sid, user string
	ctx       context.Context
	scope     Scope
	after     uint64
	options   SubscribeOptions
	remove    bool
	expected  *subscription
	drop      bool
	done      chan error
	query     func(Source) (any, bool, error)
	result    chan queryResult
}
type session struct {
	manager     *Manager
	id          string
	source      Source
	commands    chan command
	wake        chan struct{}
	subs        map[string]*subscription
	done        chan struct{}
	streamCache map[string]streamRead
	idleSince   time.Time
}
type batch struct {
	events   []Wire
	replayed bool
	size     int64
	ack      func(bool)
}
type subscription struct {
	sid, user      string
	scope          Scope
	cursor, closed uint64
	deltas         map[uint64]uint64
	broken         map[uint64]bool
	turns          map[string]bool
	position       string
	replayed       bool
	cancel         context.CancelFunc
	queue          chan batch
	bytes          int64
	collect        *batch
	consumed       chan int64
	send           Send
}

// Notification connections are independent of business bridges and publishers.
// No blocking Redis connection is allocated per viewer or per session.
func New(ctx context.Context, options *redis.Options, factory Factory, access Access, send Send, drop func(string)) *Manager {
	ctx, cancel := context.WithCancel(ctx)
	opts := *options
	opts.MinIdleConns = 0
	opts.ContextTimeoutEnabled = true
	notifyOpts := opts
	notifyOpts.PoolSize = 2
	m := &Manager{ctx: ctx, cancel: cancel, redis: redis.NewClient(&opts), notify: redis.NewClient(&notifyOpts), factory: factory, access: access, send: send, drop: drop, sessions: map[string]*session{}}
	m.wg.Add(1)
	go m.listen()
	return m
}
func (m *Manager) listen() {
	defer m.wg.Done()
	pub := m.notify.Subscribe(m.ctx, "runner:events")
	defer pub.Close()
	ch := pub.Channel()
	for {
		select {
		case <-m.ctx.Done():
			return
		case msg, ok := <-ch:
			if !ok {
				return
			}
			m.mu.Lock()
			s := m.sessions[msg.Payload]
			m.mu.Unlock()
			if s != nil {
				select {
				case s.wake <- struct{}{}:
				default:
				}
			}
		}
	}
}
func (m *Manager) Subscribe(ctx context.Context, sid, user, id string, scope Scope, after uint64) error {
	wait, err := m.BeginSubscribe(ctx, sid, user, id, scope, after)
	if err != nil {
		return err
	}
	return wait()
}

// BeginSubscribe preserves command order while letting callers wait outside a
// shared control loop. The session actor owns catchup and authorization.
func (m *Manager) BeginSubscribe(ctx context.Context, sid, user, id string, scope Scope, after uint64) (func() error, error) {
	return m.BeginSubscribeWithOptions(ctx, sid, user, id, scope, after, SubscribeOptions{})
}

func (m *Manager) BeginSubscribeWithOptions(ctx context.Context, sid, user, id string, scope Scope, after uint64, options SubscribeOptions) (func() error, error) {
	if id == "" {
		return nil, errors.New("missing session")
	}
	m.mu.Lock()
	if m.ctx.Err() != nil {
		m.mu.Unlock()
		return nil, m.ctx.Err()
	}
	s := m.sessionLocked(id)
	done := make(chan error, 1)
	select {
	case s.commands <- command{sid: sid, user: user, ctx: ctx, scope: scope, after: after, done: done, options: options}:
		m.mu.Unlock()
	default:
		m.mu.Unlock()
		return nil, errors.New("subscription busy")
	}

	return func() error {
		select {
		case err := <-done:
			return err
		case <-ctx.Done():
			return ctx.Err()
		case <-m.ctx.Done():
			return m.ctx.Err()
		}
	}, nil
}
func (m *Manager) Unsubscribe(sid, id string) {
	m.mu.Lock()
	sources := []*session{}
	for key, s := range m.sessions {
		if id == "" || key == id {
			sources = append(sources, s)
		}
	}
	m.mu.Unlock()
	for _, s := range sources {
		select {
		case s.commands <- command{sid: sid, remove: true}:
		case <-s.done:
		case <-m.ctx.Done():
		}
	}
}
func (m *Manager) Close() { m.cancel(); m.wg.Wait(); m.redis.Close(); m.notify.Close() }
func (s *session) run() {
	defer s.manager.wg.Done()
	defer close(s.done)
	defer func() {
		for _, sub := range s.subs {
			sub.cancel()
		}
	}()
	tick := time.NewTicker(2 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-s.manager.ctx.Done():
			return
		case cmd := <-s.commands:
			if cmd.query != nil {
				if err := cmd.ctx.Err(); err != nil {
					cmd.result <- queryResult{err: err}
				} else {
					value, rebuilt, err := cmd.query(s.source)
					if rebuilt {
						s.resetPositions()
					}
					cmd.result <- queryResult{value: value, err: err}
				}
				s.idleSince = time.Time{}
				if s.retireIfIdle(time.Now()) {
					return
				}
				continue
			}
			if cmd.ctx != nil && cmd.ctx.Err() != nil {
				cmd.done <- cmd.ctx.Err()
				continue
			}
			if cmd.expected != nil && s.subs[cmd.sid] != cmd.expected {
				continue
			}
			if cmd.drop {
				s.manager.drop(cmd.sid)
			}
			if cmd.remove {
				s.removeSubscriber(cmd.sid)
			} else {
				cmd.done <- s.install(cmd)
			}
		case <-s.wake:
			if len(s.subs) > 0 {
				s.pollAll()
			}
		case <-tick.C:
			if len(s.subs) > 0 {
				s.pollAll()
			}
		}
		if s.retireIfIdle(time.Now()) {
			return
		}
	}
}

func (s *session) retireIfIdle(now time.Time) bool {
	s.manager.mu.Lock()
	defer s.manager.mu.Unlock()
	if len(s.subs) > 0 || len(s.commands) > 0 {
		s.idleSince = time.Time{}
		return false
	}
	if s.idleSince.IsZero() {
		s.idleSince = now
	}
	if now.Sub(s.idleSince) < 2*time.Minute {
		return false
	}
	delete(s.manager.sessions, s.id)
	return true
}

func (s *session) removeSubscriber(sid string) {
	if old := s.subs[sid]; old != nil {
		old.cancel()
		delete(s.subs, sid)
	}
}

func (s *session) resetPositions() {
	for _, sub := range s.subs {
		sub.position = ""
	}
}

func (s *session) install(cmd command) error {
	if slots := cmd.options.Slots; slots != nil {
		select {
		case slots <- struct{}{}:
			defer func() { <-slots }()
		case <-cmd.ctx.Done():
			return cmd.ctx.Err()
		}
	}
	if err := cmd.ctx.Err(); err != nil {
		return err
	}
	// Stop the prior sender before changing the session's projection scope.
	s.removeSubscriber(cmd.sid)
	if prepare := cmd.options.Prepare; prepare != nil {
		rebuilt, err := prepare(cmd.ctx, s.source)
		if rebuilt {
			s.resetPositions()
		}
		if err != nil {
			return err
		}
	}
	ctx, cancel := context.WithCancel(s.manager.ctx)
	sub := &subscription{sid: cmd.sid, user: cmd.user, scope: cmd.scope, cursor: cmd.after,
		cancel: cancel, queue: make(chan batch, 128), consumed: make(chan int64, 128), replayed: true, send: cmd.options.Send}
	s.subs[cmd.sid] = sub
	err := s.poll(sub, true)
	if err == nil {
		err = cmd.ctx.Err()
	}
	if err != nil {
		s.removeSubscriber(cmd.sid)
		return err
	}
	s.manager.wg.Add(1)
	go s.sender(ctx, sub)
	return nil
}

func (s *session) remove(sub *subscription, drop bool) {
	select {
	case s.commands <- command{sid: sub.sid, remove: true, expected: sub, drop: drop}:
	case <-s.done:
	case <-s.manager.ctx.Done():
	}
}
func (s *session) sender(ctx context.Context, sub *subscription) {
	defer s.manager.wg.Done()
	send := sub.send
	if send == nil {
		send = s.manager.send
	}
	var pending *batch
	var sentAt time.Time
	for {
		var b batch
		if pending != nil {
			b = *pending
			pending = nil
		} else {
			select {
			case <-ctx.Done():
				return
			case b = <-sub.queue:
			}
		}
		if wait := time.Until(sentAt.Add(100 * time.Millisecond)); wait > 0 {
			timer := time.NewTimer(wait)
			select {
			case <-timer.C:
			case <-ctx.Done():
				timer.Stop()
				return
			}
		}
		for pending == nil {
			select {
			case next := <-sub.queue:
				if next.replayed != b.replayed {
					pending = &next
					break
				}
				b.events = append(b.events, next.events...)
				b.size += next.size
				previous, nextAck := b.ack, next.ack
				if nextAck != nil {
					b.ack = func(ok bool) {
						if previous != nil {
							previous(ok)
						}
						nextAck(ok)
					}
				}
			default:
				goto ready
			}
		}
	ready:
		access, err := s.manager.access(ctx, sub.user, s.id)
		expected := "viewer"
		if sub.scope.Context {
			expected = "owner"
		}
		if err != nil || access != expected || (sub.scope.Status && access != "owner") {
			sub.cancel()
			s.remove(sub, false)
			return
		}
		if ctx.Err() != nil {
			return
		}
		var ack func(bool)
		if b.ack != nil {
			ack = func(ok bool) {
				if ctx.Err() == nil {
					b.ack(ok)
				}
			}
		}
		if err = send(ctx, sub.sid, s.id, b.events, b.replayed, ack); err != nil {
			sub.cancel()
			s.remove(sub, true)
			return
		}
		sentAt = time.Now()
		if !b.replayed {
			select {
			case sub.consumed <- b.size:
			case <-ctx.Done():
				return
			}
		}
	}
}
func (s *session) enqueue(sub *subscription, events []Wire, ack ...func(bool)) error {
	if len(events) == 0 {
		return nil
	}
	for {
		select {
		case n := <-sub.consumed:
			sub.bytes -= n
		default:
			goto drained
		}
	}
drained:
	var size int64
	// Replay is a finite, expected burst; the budget only protects the live
	// stream. Counting replay bytes would drop the subscription while its
	// first projection is still being sent, so reconnect could never settle.
	if !sub.replayed {
		raw, err := json.Marshal(events)
		if err != nil {
			return err
		}
		size = int64(len(raw))
		sub.bytes += size
		if sub.bytes > 8<<20 {
			s.manager.drop(sub.sid)
			return errors.New("slow subscriber")
		}
	}
	if sub.collect != nil {
		sub.collect.events = append(sub.collect.events, events...)
		sub.collect.size += size
		previous, nextAck := sub.collect.ack, firstAck(ack)
		if nextAck != nil {
			sub.collect.ack = func(ok bool) {
				if previous != nil {
					previous(ok)
				}
				nextAck(ok)
			}
		}
		return nil
	}
	select {
	case sub.queue <- batch{events: events, replayed: sub.replayed, size: size, ack: firstAck(ack)}:
		return nil
	default:
		s.manager.drop(sub.sid)
		return errors.New("slow subscriber")
	}
}
func (s *session) pollAll() {
	s.streamCache = map[string]streamRead{}
	rebuilt, err := s.source.Refresh(s.manager.ctx)
	if err != nil {
		for sid, sub := range s.subs {
			sub.cancel()
			s.manager.drop(sid)
			delete(s.subs, sid)
		}
		return
	}
	for sid, sub := range s.subs {
		if rebuilt {
			sub.position = ""
		}
		if err := s.poll(sub, false); err != nil {
			sub.cancel()
			s.manager.drop(sid)
			delete(s.subs, sid)
		}
	}
}
func key(id string) string { return "sess:{" + id + "}:evt" }
func number(v any) uint64 {
	switch n := v.(type) {
	case uint64:
		return n
	case float64:
		if n > 0 {
			return uint64(n)
		}
	case int:
		if n > 0 {
			return uint64(n)
		}
	}
	return 0
}

func (s *session) poll(sub *subscription, refresh bool) error {
	if sub.collect != nil {
		return s.project(sub, refresh)
	}
	b := batch{replayed: sub.replayed}
	sub.collect = &b
	err := s.project(sub, refresh)
	sub.collect = nil
	if err != nil || len(b.events) == 0 {
		return err
	}
	select {
	case sub.queue <- b:
		return nil
	default:
		s.manager.drop(sub.sid)
		return errors.New("slow subscriber")
	}
}
func (s *session) project(sub *subscription, refresh bool) error {

	ctx, cancel := context.WithTimeout(s.manager.ctx, 5*time.Second)
	defer cancel()
	if refresh {
		s.streamCache = map[string]streamRead{}
		if _, err := s.source.Refresh(s.manager.ctx); err != nil {
			return err
		}
	}
	var rows []redis.XMessage
	initial := sub.position == ""
	if initial {
		tail, err := s.readStream(ctx, "tail", "")
		if err != nil {
			return s.catchup(sub)
		}
		sub.position = "0-0"
		if len(tail) > 0 {
			sub.position = tail[0].ID
		}
		sub.deltas = map[uint64]uint64{}
		sub.broken = map[uint64]bool{}
		sub.turns = map[string]bool{}
		state, _ := s.source.State(ctx)
		retract := Wire{}
		if sub.scope.Context && !sub.scope.Status {
			if plan, exists := state["active_plan"]; exists {
				retract["active_plan"], retract["active_branch_tip"] = plan, state["active_branch_tip"]
			}
		}
		if err := s.enqueue(sub, []Wire{{"type": "log:retract", "payload": retract}}); err != nil {
			return err
		}
		if state["source"] == "replay" {
			if err := s.enqueue(sub, []Wire{{"type": "replay:state", "payload": Wire{"status": state["status"], "replayed": true, "reconciled": true}}}); err != nil {
				return err
			}
		}
		rows, err = s.readStream(ctx, "bootstrap", sub.position)
		if err != nil {
			sub.position = ""
			return s.catchup(sub)
		}
	} else {
		if sub.position != "0-0" {
			last, err := s.readStream(ctx, "boundary", sub.position)
			if err != nil {
				sub.position = ""
				return s.catchup(sub)
			}
			if len(last) == 0 {
				sub.position = ""
				return s.poll(sub, false)
			}
		}
		var err error
		rows, err = s.readStream(ctx, "next", sub.position)
		if err != nil && err != redis.Nil {
			sub.position = ""
			return s.catchup(sub)
		}
	}
	if err := s.catchup(sub); err != nil {
		return err
	}
	for _, row := range rows {
		var event Wire
		raw, _ := row.Values["payload"].(string)
		if err := json.Unmarshal([]byte(raw), &event); err != nil {
			return err
		}
		if event["session_id"] != s.id {
			return errors.New("event session mismatch")
		}
		if number(event["log_seq"]) == 0 {
			step, delta := number(event["step_log_seq"]), number(event["delta_seq"])
			if step > 0 && step <= sub.closed {
				continue
			}
			if event["kind"] == "llm_reset" {
				delete(sub.deltas, step)
				delete(sub.broken, step)
			}
			if delta > 0 {
				if delta <= sub.deltas[step] || sub.broken[step] {
					continue
				}
				if delta != sub.deltas[step]+1 {
					sub.broken[step] = true
					if err := s.enqueue(sub, []Wire{{"type": "log:retract", "payload": Wire{}}}); err != nil {
						return err
					}
					continue
				}
			}
			event["start_step"] = sub.deltas[step] == 0
			turn := ""
			if event["kind"] == "replay:playback" {
				p, _ := event["payload"].(Wire)
				w, _ := p["payload"].(Wire)
				turn, _ = w["turn_id"].(string)
				event["start_turn"] = turn != "" && !sub.turns[turn]
			}
			wires, err := s.source.Project(event, sub.scope)
			if err != nil {
				return err
			}
			if delta > 0 {
				if len(wires) > 0 {
					var ack func(bool)
					if sub.scope.Context && !sub.replayed {
						if observer, ok := s.source.(interface{ Observe(Wire, []Wire) func(bool) }); ok {
							ack = observer.Observe(event, wires)
						}
					}
					if err := s.enqueue(sub, []Wire{{"type": "log:delta", "step_log_seq": step, "delta_seq": delta, "payload": Wire{"events": wires}}}, ack); err != nil {
						return err
					}
				}
				sub.deltas[step] = delta
			} else {
				if err := s.enqueue(sub, wires); err != nil {
					return err
				}
			}
			if turn != "" && len(wires) > 0 {
				sub.turns[turn] = true
			}
			for _, w := range wires {
				if w["type"] == "replay:end" {
					sub.turns = map[string]bool{}
				}
			}
		}
		if !initial {
			sub.position = row.ID
		}
	}
	sub.replayed = false
	if len(rows) == 256 && !initial {
		select {
		case s.wake <- struct{}{}:
		default:
		}
	}
	return nil
}
func (s *session) catchup(sub *subscription) error {
	// Resume from the subscription cursor. The client's LogCursor already
	// applied every record at or below it, so rebuilding from log_seq 0 only
	// replays the whole session on every reconnect. A retry after a partial
	// delivery still collects snapshots from the records it missed because
	// each snapshot stays on the record that produced it.
	if closed, ok := s.source.(interface{ Closed() uint64 }); ok {
		if seq := closed.Closed(); seq > sub.closed {
			sub.closed = seq
		}
	}
	// Shared projection work must outlive an individual subscribe ACK or Redis
	// deadline. Otherwise long cold histories lose their cache on every retry.
	// run() still rejects a cancelled subscriber before installing its sender,
	// and manager shutdown cancels this work.
	records, err := s.source.Read(s.manager.ctx, sub.cursor, sub.scope)
	if err != nil {
		return err
	}
	events := make([]Wire, 0, len(records))
	for _, r := range records {
		seq := number(r["log_seq"])
		if seq <= sub.cursor {
			continue
		}
		payload := Wire{"events": r["events"], "kind": r["kind"]}
		if r["kind"] == "truncate" {
			payload["epoch"] = r["epoch"]
		}
		events = append(events, Wire{"type": "log:record", "log_seq": seq, "payload": payload})
		sub.cursor = seq
		if r["kind"] == "step_end" || r["kind"] == "run_end" || r["kind"] == "truncate" {
			sub.closed = seq
		}
	}
	for step := range sub.deltas {
		if step <= sub.closed {
			delete(sub.deltas, step)
			delete(sub.broken, step)
		}
	}
	return s.enqueue(sub, events)
}

func firstAck(callbacks []func(bool)) func(bool) {
	if len(callbacks) > 0 {
		return callbacks[0]
	}
	return nil
}

type streamRead struct {
	rows []redis.XMessage
	err  error
}

func (s *session) readStream(ctx context.Context, op, position string) ([]redis.XMessage, error) {
	k := op + ":" + position
	if r, ok := s.streamCache[k]; ok {
		return r.rows, r.err
	}
	var r streamRead
	switch op {
	case "tail":
		r.rows, r.err = s.manager.redis.XRevRangeN(ctx, key(s.id), "+", "-", 1).Result()
	case "bootstrap":
		r.rows, r.err = s.manager.redis.XRange(ctx, key(s.id), "-", position).Result()
	case "boundary":
		r.rows, r.err = s.manager.redis.XRangeN(ctx, key(s.id), position, position, 1).Result()
	case "next":
		streams, err := s.manager.redis.XRead(ctx, &redis.XReadArgs{Streams: []string{key(s.id), position}, Count: 256, Block: -1}).Result()
		r.err = err
		for _, stream := range streams {
			r.rows = append(r.rows, stream.Messages...)
		}
	}
	if s.streamCache == nil {
		s.streamCache = map[string]streamRead{}
	}
	s.streamCache[k] = r
	return r.rows, r.err
}

func (m *Manager) sessionLocked(id string) *session {
	s := m.sessions[id]
	if s == nil {
		s = &session{manager: m, id: id, source: m.factory(id), commands: make(chan command, 32), wake: make(chan struct{}, 1), subs: map[string]*subscription{}, done: make(chan struct{})}
		m.sessions[id] = s
		m.wg.Add(1)
		go s.run()
	}
	return s
}

type queryResult struct {
	value any
	err   error
}

// Query reads the same actor-owned source without creating a viewer or cursor.
// The query returns detached/immutable values and whether its root refresh
// rebuilt history, so existing viewers reset the same Redis repair position.
func (m *Manager) Query(ctx context.Context, id string, query func(Source) (any, bool, error)) (any, error) {
	value, _, err := m.query(ctx, id, query, true)
	return value, err
}

// QueryExisting shares an actor only if it is already registered.
func (m *Manager) QueryExisting(ctx context.Context, id string, query func(Source) (any, bool, error)) (any, bool, error) {
	return m.query(ctx, id, query, false)
}

func (m *Manager) query(ctx context.Context, id string, query func(Source) (any, bool, error), create bool) (any, bool, error) {
	if id == "" {
		return nil, false, errors.New("missing session")
	}
	m.mu.Lock()
	if m.ctx.Err() != nil {
		m.mu.Unlock()
		return nil, false, m.ctx.Err()
	}
	s := m.sessions[id]
	if create {
		s = m.sessionLocked(id)
	}
	if s == nil {
		m.mu.Unlock()
		return nil, false, nil
	}
	done := make(chan queryResult, 1)
	select {
	case s.commands <- command{ctx: ctx, query: query, result: done}:
		m.mu.Unlock()
	default:
		m.mu.Unlock()
		return nil, true, errors.New("session query busy")
	}
	select {
	case result := <-done:
		return result.value, true, result.err
	case <-ctx.Done():
		return nil, true, ctx.Err()
	case <-m.ctx.Done():
		return nil, true, m.ctx.Err()
	}
}
