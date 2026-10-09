package socketiogateway

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/runnerstream"
	"github.com/redis/go-redis/v9"
)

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
