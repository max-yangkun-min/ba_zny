package socketiogateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/runnerstream"
	"github.com/redis/go-redis/v9"
)

// Simulate a transient reply failure without repeating subscription installation.
type failFirstReply struct {
	redis.Hook
	calls int
}

func (h *failFirstReply) DialHook(next redis.DialHook) redis.DialHook          { return next }
func (h *failFirstReply) ProcessHook(next redis.ProcessHook) redis.ProcessHook { return next }
func (h *failFirstReply) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return func(ctx context.Context, cmds []redis.Cmder) error {
		h.calls++
		if h.calls == 1 {
			return errors.New("temporary reply failure")
		}
		return next(ctx, cmds)
	}
}

func TestReplyControlRetriesSubscriptionResultOnly(t *testing.T) {
	mini := miniredis.RunT(t)
	g := &Gateway{ctx: context.Background(), redis: redis.NewClient(&redis.Options{Addr: mini.Addr()})}
	defer g.redis.Close()
	h := &failFirstReply{}
	g.redis.AddHook(h)
	g.replyControl(record{Op: "runner_subscribe", RequestID: "once"}, true, true)
	key := prefix + "reply:once"
	replies, err := mini.List(key)
	if err != nil || len(replies) != 1 || replies[0] != `{"data":true,"ok":true}` || h.calls != 2 {
		t.Fatalf("failed to return original subscription result: %v %v attempts=%d", replies, err, h.calls)
	}
	mini.FastForward(11 * time.Second)
	if mini.Exists(key) {
		t.Fatal("unclaimed reply was not expired")
	}
}

type blockedSubscriptionSource struct {
	once             sync.Once
	entered, release chan struct{}
}

func (s *blockedSubscriptionSource) Refresh(context.Context) (bool, error) {
	s.once.Do(func() { close(s.entered); <-s.release })
	return false, nil
}
func (*blockedSubscriptionSource) Read(context.Context, uint64, runnerstream.Scope) ([]runnerstream.Wire, error) {
	return nil, nil
}
func (*blockedSubscriptionSource) Project(runnerstream.Wire, runnerstream.Scope) ([]runnerstream.Wire, error) {
	return nil, nil
}
func (*blockedSubscriptionSource) State(context.Context) (runnerstream.Wire, error) {
	return runnerstream.Wire{}, nil
}

func TestColdSubscriptionDoesNotBlockRelayControl(t *testing.T) {
	mini := miniredis.RunT(t)
	ctx, cancel := context.WithCancel(context.Background())
	source := &blockedSubscriptionSource{entered: make(chan struct{}), release: make(chan struct{})}
	unblock := sync.OnceFunc(func() { close(source.release) })
	opts := &redis.Options{Addr: mini.Addr()}
	g := &Gateway{ctx: ctx, redis: redis.NewClient(opts), peers: map[string]*peer{"viewer": {user: "owner"}}}
	g.runner = runnerstream.New(ctx, opts, func(string) runnerstream.Source { return source },
		func(context.Context, string, string) (string, error) { return "owner", nil },
		func(context.Context, string, string, []runnerstream.Wire, bool, func(bool)) error { return nil }, func(string) {})
	defer func() { unblock(); cancel(); g.runner.Close(); g.wg.Wait(); g.redis.Close() }()
	relayDone := make(chan struct{})
	go func() {
		g.control(record{Op: "runner_subscribe", SID: "viewer", SessionID: "session", Context: true, RequestID: "subscribe"})
		g.control(record{Op: "connected", SID: "viewer", RequestID: "connected"})
		close(relayDone)
	}()
	select {
	case <-source.entered:
	case <-time.After(time.Second):
		t.Fatal("catchup did not start")
	}
	select {
	case <-relayDone:
	case <-time.After(time.Second):
		t.Fatal("cold catchup blocked the next relay control")
	}
	replies, err := mini.List(prefix + "reply:connected")
	if err != nil || len(replies) != 1 || replies[0] != `{"data":true,"ok":true}` {
		t.Fatalf("next control reply: %v %v", replies, err)
	}
	if mini.Exists(prefix + "reply:subscribe") {
		t.Fatal("subscribe replied before catchup completed")
	}
	unblock()
	g.wg.Wait()
	replies, err = mini.List(prefix + "reply:subscribe")
	if err != nil || len(replies) != 1 || replies[0] != `{"data":true,"ok":true}` {
		t.Fatalf("subscription completion reply: %v %v", replies, err)
	}
}

type subscriptionTransport struct {
	mu      sync.Mutex
	members map[string]bool
	packets chan runnerPacket
}

func (p *subscriptionTransport) emit(event string, args []any, _ time.Duration) error {
	p.packets <- runnerPacket{event: event, data: args[0].(map[string]any)}
	return nil
}
func (*subscriptionTransport) close()         {}
func (*subscriptionTransport) writable() bool { return true }
func (p *subscriptionTransport) rooms() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	var rooms []string
	for room := range p.members {
		rooms = append(rooms, room)
	}
	return rooms
}
func (p *subscriptionTransport) join(room string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.members[room] = true
}
func (p *subscriptionTransport) leave(room string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.members, room)
}

type statusReplaySource struct{}

func (statusReplaySource) Refresh(context.Context) (bool, error) { return false, nil }
func (statusReplaySource) Read(_ context.Context, _ uint64, scope runnerstream.Scope) ([]runnerstream.Wire, error) {
	if !scope.Status || !scope.Context {
		return nil, errors.New("expected owner status scope")
	}
	return []runnerstream.Wire{{
		"log_seq": 7, "kind": "run_end",
		"events": []runnerstream.Wire{{
			"type": "chat:end", "payload": runnerstream.Wire{"status": "completed", "chat_run_id": "past"},
		}},
	}}, nil
}
func (statusReplaySource) Project(runnerstream.Wire, runnerstream.Scope) ([]runnerstream.Wire, error) {
	return nil, nil
}
func (statusReplaySource) State(context.Context) (runnerstream.Wire, error) {
	return nil, nil
}

func TestStatusBatchKeepsOrderAndIsolatesSlowFailure(t *testing.T) {
	mini := miniredis.RunT(t)
	ctx, cancel := context.WithCancel(context.Background())
	opts := &redis.Options{Addr: mini.Addr()}
	client := &peer{user: "owner", transport: &subscriptionTransport{
		members: map[string]bool{"session000": true, "session000:tokens": true, "session000:shared:tokens": true},
		packets: make(chan runnerPacket, 200),
	}}
	g := &Gateway{ctx: ctx, redis: redis.NewClient(opts), peers: map[string]*peer{"client": client}}
	g.ConfigureSession(func(string) runnerstream.Source { return statusReplaySource{} }, deliveryOwner, opts)
	release := make(chan struct{})
	unblock := sync.OnceFunc(func() { close(release) })
	defer func() { unblock(); cancel(); g.wg.Wait(); g.runner.Close(); g.redis.Close() }()
	g.ConfigureSubscriptionState(func(ctx context.Context, id string, _ runnerstream.Source) (bool, bool, error) {
		if id == "session001" {
			<-release
			return false, false, context.DeadlineExceeded
		}
		return id == "session000", false, nil
	})
	items := make([]subscriptionRequest, 200)
	for i := range items {
		items[i] = subscriptionRequest{SessionID: fmt.Sprintf("session%03d", i), Mode: "status",
			Context: true, Format: "raw", Resume: true}
	}
	g.control(record{Op: "runner_subscribe_batch", SID: "client", RequestID: "batch", Subscriptions: items})
	packets := client.transport.(*subscriptionTransport).packets
	for range len(items) - 1 {
		select {
		case packet := <-packets:
			if packet.event != "chat:end" || packet.data["session_id"] == "session001" {
				t.Fatalf("unexpected status replay: %#v", packet)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("one slow installation stalled the other sessions")
		}
	}
	unblock()
	g.wg.Wait()
	results := batchResults(t, mini, "batch")
	if len(results) != len(items) {
		t.Fatalf("received %d results", len(results))
	}
	for i, result := range results {
		if result.OK != (i != 1) || result.Running != (i == 0) || result.LeftFull != (i == 0) {
			t.Fatalf("result %d = %+v", i, result)
		}
	}
	if client.hasRoom("session000") || client.hasRoom("session000:tokens") ||
		client.hasRoom("session000:shared:tokens") || !client.hasRoom("session000:status") {
		t.Fatalf("unexpected rooms after downgrade: %v", client.rooms())
	}
}

func TestStatusBatchAnonymousAndPerConnectionFormats(t *testing.T) {
	mini := miniredis.RunT(t)
	ctx, cancel := context.WithCancel(context.Background())
	opts := &redis.Options{Addr: mini.Addr()}
	const id = "37cac299-737a-4520-9e30-33ca5d873991"
	user := "anonymous-" + id
	peers := map[string]*peer{}
	for _, sid := range []string{"initial", "resume", "log"} {
		peers[sid] = &peer{user: user, transport: &subscriptionTransport{
			members: map[string]bool{}, packets: make(chan runnerPacket, 4),
		}}
	}
	g := &Gateway{ctx: ctx, redis: redis.NewClient(opts), peers: peers}
	g.ConfigureSession(func(string) runnerstream.Source { return statusReplaySource{} }, deliveryOwner, opts)
	g.ConfigureSubscriptionState(func(context.Context, string, runnerstream.Source) (bool, bool, error) { return false, false, nil })
	defer func() { cancel(); g.wg.Wait(); g.runner.Close(); g.redis.Close() }()

	for _, sid := range []string{"initial", "resume", "log"} {
		item := subscriptionRequest{SessionID: id, Mode: "status", Context: true, Resume: sid == "resume"}
		if sid == "log" {
			item.Format = "log"
			item.After = 7 // Durable replay has nothing after this cursor.
		}
		foreign := item
		foreign.SessionID = "another-session"
		g.control(record{Op: "runner_subscribe_batch", SID: sid, RequestID: sid, Subscriptions: []subscriptionRequest{item, foreign}})
	}
	g.wg.Wait()
	for sid, p := range peers {
		results := batchResults(t, mini, sid)
		if len(results) != 2 || !results[0].OK || results[1].OK || p.hasRoom("another-session:status") {
			t.Fatalf("%s: %+v, rooms %v", sid, results, p.rooms())
		}
	}
	for sid, want := range map[string]string{"resume": "chat:end", "log": "turn:events"} {
		select {
		case packet := <-peers[sid].transport.(*subscriptionTransport).packets:
			if packet.event != want {
				t.Fatalf("%s received %#v", sid, packet)
			}
			if sid == "log" {
				events := packet.data["events"].([]map[string]any)
				if len(events) != 1 || events[0]["type"] != "log:retract" {
					t.Fatalf("log cursor replayed acknowledged records: %#v", events)
				}
			}
		case <-time.After(time.Second):
			t.Fatalf("%s did not receive %s", sid, want)
		}
	}
	select {
	case packet := <-peers["initial"].transport.(*subscriptionTransport).packets:
		t.Fatalf("headless first subscription received %#v", packet)
	default:
	}
}

func batchResults(t *testing.T, redis *miniredis.Miniredis, id string) []statusSubscriptionReply {
	t.Helper()
	replies, err := redis.List(prefix + "reply:" + id)
	if err != nil || len(replies) != 1 {
		t.Fatalf("batch reply: %v, %v", replies, err)
	}
	var reply struct {
		OK   bool
		Data []statusSubscriptionReply
	}
	if err := json.Unmarshal([]byte(replies[0]), &reply); err != nil || !reply.OK {
		t.Fatalf("batch reply: %s, %v", replies[0], err)
	}
	return reply.Data
}
