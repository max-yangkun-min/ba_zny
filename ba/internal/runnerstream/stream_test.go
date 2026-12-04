package runnerstream

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

type testSource struct {
	mu      sync.Mutex
	records []Wire
	reads   int
}

func TestIdleSourceRetainedUntilExpiry(t *testing.T) {
	m := &Manager{sessions: map[string]*session{}}
	s := &session{manager: m, id: "s1", subs: map[string]*subscription{}, commands: make(chan command, 1)}
	m.sessions[s.id] = s
	now := time.Unix(1000, 0)
	if s.retireIfIdle(now) || s.retireIfIdle(now.Add(time.Minute)) || m.sessions[s.id] != s {
		t.Fatal("thinking pause discarded the shared source")
	}
	s.commands <- command{sid: "new"}
	if s.retireIfIdle(now.Add(2 * time.Minute)) {
		t.Fatal("retired a source with a queued subscriber")
	}
	<-s.commands
	s.subs["new"] = &subscription{}
	if s.retireIfIdle(now.Add(3*time.Minute)) || !s.idleSince.IsZero() {
		t.Fatal("active source retained an old idle deadline")
	}
	delete(s.subs, "new")
	if s.retireIfIdle(now.Add(4*time.Minute)) || !s.retireIfIdle(now.Add(6*time.Minute)) || m.sessions[s.id] != nil {
		t.Fatal("expired source was not released")
	}
}

func (f *testSource) Refresh(context.Context) (bool, error) { return false, nil }
func (f *testSource) Read(_ context.Context, after uint64, scope Scope) ([]Wire, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reads++
	var out []Wire
	for _, r := range f.records {
		if number(r["log_seq"]) > after {
			out = append(out, r)
		}
	}
	return out, nil
}
func (f *testSource) Project(e Wire, scope Scope) ([]Wire, error) {
	if scope.Status || !scope.Tokens {
		return nil, nil
	}
	return []Wire{{"type": "llm:content:delta", "payload": e["payload"]}}, nil
}
func (f *testSource) State(context.Context) (Wire, error) { return Wire{"source": "runner"}, nil }
func receive(t *testing.T, ch <-chan []Wire) []Wire {
	t.Helper()
	select {
	case w := <-ch:
		return w
	case <-time.After(2 * time.Second):
		t.Fatal("delivery deadline")
		return nil
	}
}
func TestLateJoinCatchupGapAndUnpublishedTerminal(t *testing.T) {
	mini := miniredis.RunT(t)
	ctx := context.Background()
	opts := &redis.Options{Addr: mini.Addr()}
	r := redis.NewClient(opts)
	defer r.Close()
	source := &testSource{records: []Wire{{"kind": "step_start", "log_seq": uint64(1), "events": []Wire{}}}}
	add := func(n uint64) {
		b, _ := json.Marshal(Wire{"session_id": "s1", "kind": "llm_delta", "step_log_seq": 1, "delta_seq": n, "payload": Wire{"content": "x"}})
		if err := r.XAdd(ctx, &redis.XAddArgs{Stream: key("s1"), Values: map[string]any{"payload": string(b)}}).Err(); err != nil {
			t.Fatal(err)
		}
	}
	for n := uint64(1); n <= 300; n++ {
		add(n)
	}
	ch := make(chan []Wire, 512)
	m := New(ctx, opts, func(string) Source { return source }, func(context.Context, string, string) (string, error) { return "owner", nil }, func(_ context.Context, _, _ string, e []Wire, _ bool, _ func(bool)) error {
		for _, event := range e {
			ch <- []Wire{event}
		}
		return nil
	}, func(string) {})
	defer m.Close()
	if err := m.Subscribe(ctx, "a", "u", "s1", Scope{Context: true, Tokens: true}, 0); err != nil {
		t.Fatal(err)
	}
	if receive(t, ch)[0]["type"] != "log:retract" {
		t.Fatal("no reset")
	}
	receive(t, ch)
	for n := uint64(1); n <= 300; n++ {
		w := receive(t, ch)[0]
		if w["type"] != "log:delta" || number(w["delta_seq"]) != n {
			t.Fatal(w)
		}
	}
	add(302)
	m.mu.Lock()
	s := m.sessions["s1"]
	m.mu.Unlock()
	s.wake <- struct{}{}
	if receive(t, ch)[0]["type"] != "log:retract" {
		t.Fatal("gap kept an incomplete overlay")
	}
	source.mu.Lock()
	source.records = append(source.records, Wire{"kind": "run_end", "log_seq": uint64(5), "events": []Wire{{"type": "chat:end", "payload": Wire{"status": "completed"}}}})
	source.mu.Unlock()
	s.wake <- struct{}{}
	w := receive(t, ch)[0]
	if w["type"] != "log:record" || number(w["log_seq"]) != 5 {
		t.Fatal(w)
	}
	m.Unsubscribe("a", "s1")
	if err := m.Subscribe(ctx, "b", "u", "s1", Scope{Context: true, Tokens: true}, 0); err != nil {
		t.Fatal(err)
	}
	m.mu.Lock()
	retained := m.sessions["s1"] == s
	m.mu.Unlock()
	if !retained {
		t.Fatal("next question rebuilt the shared source")
	}
}
func TestRevocationAndSlowSubscriberDoNotBlockAnotherViewer(t *testing.T) {
	mini := miniredis.RunT(t)
	ctx := context.Background()
	source := &testSource{}
	var mu sync.Mutex
	allowed := true
	good := make(chan []Wire, 10)
	entered := make(chan struct{}, 1)
	dropped := make(chan string, 10)
	m := New(ctx, &redis.Options{Addr: mini.Addr()}, func(string) Source { return source }, func(_ context.Context, user, _ string) (string, error) {
		mu.Lock()
		defer mu.Unlock()
		if user == "bad" && !allowed {
			return "", nil
		}
		return "owner", nil
	}, func(ctx context.Context, sid, _ string, e []Wire, _ bool, _ func(bool)) error {
		if sid == "slow" {
			select {
			case entered <- struct{}{}:
			default:
			}
			<-ctx.Done()
			return ctx.Err()
		}
		good <- e
		return nil
	}, func(sid string) { dropped <- sid })
	defer m.Close()
	if err := m.Subscribe(ctx, "slow", "bad", "s1", Scope{Context: true}, 0); err != nil {
		t.Fatal(err)
	}
	<-entered
	if err := m.Subscribe(ctx, "good", "u", "s1", Scope{Context: true}, 0); err != nil {
		t.Fatal(err)
	}
	receive(t, good)
	m.mu.Lock()
	s := m.sessions["s1"]
	m.mu.Unlock()
	slow := s.subs["slow"]
	for i := 0; i < 129; i++ {
		if err := s.enqueue(slow, []Wire{{"type": "progress", "payload": Wire{}}}); err != nil {
			break
		}
	}
	select {
	case sid := <-dropped:
		if sid != "slow" {
			t.Fatal(sid)
		}
	case <-time.After(time.Second):
		t.Fatal("slow queue unbounded")
	}
	m.Unsubscribe("slow", "s1")
	mu.Lock()
	allowed = false
	mu.Unlock()
	if err := m.Subscribe(ctx, "revoked", "bad", "s1", Scope{Context: true}, 0); err != nil {
		t.Fatal(err)
	}
	m.Unsubscribe("revoked", "s1")
}

func TestReplacementIgnoresCancelledSenderCleanup(t *testing.T) {
	mini := miniredis.RunT(t)
	entered := make(chan struct{})
	release := make(chan struct{})
	delivered := make(chan string, 10)
	source := &testSource{}
	dropped := make(chan string, 10)
	var once sync.Once
	m := New(context.Background(), &redis.Options{Addr: mini.Addr()}, func(string) Source { return source }, func(context.Context, string, string) (string, error) { return "owner", nil }, func(ctx context.Context, sid, _ string, e []Wire, _ bool, _ func(bool)) error {
		first := false
		once.Do(func() { first = true; close(entered) })
		if first {
			<-ctx.Done()
			<-release
			return ctx.Err()
		}
		delivered <- sid
		return nil
	}, func(sid string) { dropped <- sid })
	defer m.Close()
	scope := Scope{Context: true}
	if err := m.Subscribe(context.Background(), "same", "u", "s1", scope, 0); err != nil {
		t.Fatal(err)
	}
	<-entered
	if err := m.Subscribe(context.Background(), "same", "u", "s1", scope, 0); err != nil {
		t.Fatal(err)
	}
	select {
	case <-delivered:
	case <-time.After(time.Second):
		t.Fatal("replacement did not send")
	}
	close(release)
	m.mu.Lock()
	s := m.sessions["s1"]
	m.mu.Unlock()
	s.remove(&subscription{sid: "same"}, true)
	if err := m.Subscribe(context.Background(), "barrier", "u", "s1", scope, 0); err != nil {
		t.Fatal(err)
	}
	select {
	case sid := <-dropped:
		t.Fatalf("replacement socket dropped: %s", sid)
	default:
	}
	select {
	case <-delivered:
	case <-time.After(time.Second):
		t.Fatal("barrier did not send")
	}
	source.mu.Lock()
	source.records = []Wire{{"kind": "run_end", "log_seq": uint64(1), "events": []Wire{}}}
	source.mu.Unlock()
	s.wake <- struct{}{}
	for {
		select {
		case sid := <-delivered:
			if sid == "same" {
				return
			}
		case <-time.After(time.Second):
			t.Fatal("replacement subscription removed")
		}
	}
}

func TestQueuedFramesShareFreshAccessCheck(t *testing.T) {
	mini := miniredis.RunT(t)
	entered, release := make(chan struct{}), make(chan struct{})
	delivered := make(chan int, 10)
	var mu sync.Mutex
	checks := 0
	var once sync.Once
	m := New(context.Background(), &redis.Options{Addr: mini.Addr()}, func(string) Source { return &testSource{} }, func(context.Context, string, string) (string, error) {
		mu.Lock()
		checks++
		mu.Unlock()
		return "owner", nil
	}, func(_ context.Context, _, _ string, events []Wire, _ bool, _ func(bool)) error {
		once.Do(func() { close(entered); <-release })
		delivered <- len(events)
		return nil
	}, func(string) {})
	defer m.Close()
	if err := m.Subscribe(context.Background(), "a", "u", "s", Scope{Context: true}, 0); err != nil {
		t.Fatal(err)
	}
	<-entered
	m.mu.Lock()
	s := m.sessions["s"]
	m.mu.Unlock()
	sub := &subscription{sid: "a", user: "u", scope: Scope{Context: true}, queue: make(chan batch, 128), consumed: make(chan int64, 128), cancel: func() {}}
	for i := 0; i < 100; i++ {
		sub.queue <- batch{events: []Wire{{"type": "log:delta"}}, size: 1}
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	m.wg.Add(1)
	go s.sender(ctx, sub)
	close(release)
	total := 0
	for total < 101 {
		select {
		case n := <-delivered:
			total += n
		case <-time.After(time.Second):
			t.Fatal("frames missing")
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if checks != 2 {
		t.Fatalf("100 queued frames used %d ACL checks, want one plus bootstrap", checks)
	}
}

type blockedInitialSource struct {
	testSource
	once             sync.Once
	entered, release chan struct{}
}

func (f *blockedInitialSource) Refresh(context.Context) (bool, error) {
	f.once.Do(func() { close(f.entered); <-f.release })
	return false, nil
}
func TestCancelledInitialReadDoesNotInstallSender(t *testing.T) {
	mini := miniredis.RunT(t)
	source := &blockedInitialSource{entered: make(chan struct{}), release: make(chan struct{})}
	delivered := make(chan string, 10)
	m := New(context.Background(), &redis.Options{Addr: mini.Addr()}, func(string) Source { return source }, func(context.Context, string, string) (string, error) { return "owner", nil }, func(_ context.Context, sid, _ string, _ []Wire, _ bool, _ func(bool)) error {
		delivered <- sid
		return nil
	}, func(string) {})
	defer m.Close()
	ctx, cancel := context.WithCancel(context.Background())
	result := make(chan error, 1)
	go func() { result <- m.Subscribe(ctx, "cancelled", "u", "s", Scope{Context: true}, 0) }()
	<-source.entered
	cancel()
	if err := <-result; err != context.Canceled {
		t.Fatal(err)
	}
	close(source.release)
	if err := m.Subscribe(context.Background(), "good", "u", "s", Scope{Context: true}, 0); err != nil {
		t.Fatal(err)
	}
	select {
	case sid := <-delivered:
		if sid != "good" {
			t.Fatalf("cancelled subscription sent: %s", sid)
		}
	case <-time.After(time.Second):
		t.Fatal("valid subscription did not send")
	}
}

type coldProjectionSource struct {
	testSource
	entered chan context.Context
	release chan struct{}
	built   bool
}

func (s *coldProjectionSource) Read(ctx context.Context, after uint64, scope Scope) ([]Wire, error) {
	if !s.built {
		s.entered <- ctx
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-s.release:
			s.built = true
		}
	}
	return s.testSource.Read(ctx, after, scope)
}

func TestColdProjectionSurvivesSubscribeDeadline(t *testing.T) {
	mini := miniredis.RunT(t)
	source := &coldProjectionSource{entered: make(chan context.Context, 1), release: make(chan struct{})}
	delivered := make(chan []Wire, 4)
	m := New(context.Background(), &redis.Options{Addr: mini.Addr()}, func(string) Source { return source },
		func(context.Context, string, string) (string, error) { return "owner", nil },
		func(_ context.Context, _, _ string, events []Wire, _ bool, _ func(bool)) error {
			delivered <- events
			return nil
		}, func(string) {})
	defer m.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	wait, err := m.BeginSubscribe(ctx, "cancelled", "u", "s", Scope{Context: true}, 0)
	if err != nil {
		t.Fatal(err)
	}
	readCtx := <-source.entered
	_, limited := readCtx.Deadline()
	cancel()
	err = wait()
	stillActive := readCtx.Err() == nil
	close(source.release)
	if err != context.Canceled || limited || !stillActive {
		t.Fatalf("shared projection inherited network/request deadline: err=%v limited=%v active=%v", err, limited, stillActive)
	}
	if err := m.Subscribe(context.Background(), "retry", "u", "s", Scope{Context: true}, 0); err != nil {
		t.Fatal(err)
	}
	receive(t, delivered)
	source.mu.Lock()
	reads := source.reads
	source.mu.Unlock()
	if reads < 2 {
		t.Fatal("retry did not reuse the completed shared projection")
	}
}

func TestShutdownCancelsColdProjection(t *testing.T) {
	mini := miniredis.RunT(t)
	source := &coldProjectionSource{entered: make(chan context.Context, 1), release: make(chan struct{})}
	m := New(context.Background(), &redis.Options{Addr: mini.Addr()}, func(string) Source { return source },
		func(context.Context, string, string) (string, error) { return "owner", nil },
		func(context.Context, string, string, []Wire, bool, func(bool)) error { return nil }, func(string) {})
	wait, err := m.BeginSubscribe(context.Background(), "viewer", "u", "s", Scope{}, 0)
	if err != nil {
		m.Close()
		t.Fatal(err)
	}
	readCtx := <-source.entered
	m.Close()
	if readCtx.Err() != context.Canceled || wait() != context.Canceled {
		t.Fatal("shutdown did not cancel shared projection")
	}
}

type timingSource struct{ testSource }

func (s *timingSource) Observe(Wire, []Wire) func(bool) { return func(bool) {} }

func TestDeliveryObserverOnlyForLiveOwner(t *testing.T) {
	mini := miniredis.RunT(t)
	ctx := context.Background()
	opts := &redis.Options{Addr: mini.Addr()}
	r := redis.NewClient(opts)
	defer r.Close()
	add := func(n int) {
		raw, _ := json.Marshal(Wire{"session_id": "s1", "kind": "llm_delta", "step_log_seq": 1, "delta_seq": n, "payload": Wire{"content": "x"}})
		if err := r.XAdd(ctx, &redis.XAddArgs{Stream: key("s1"), Values: map[string]any{"payload": string(raw)}}).Err(); err != nil {
			t.Fatal(err)
		}
	}
	add(1)
	type delivery struct {
		sid                string
		replayed, observed bool
	}
	ch := make(chan delivery, 10)
	m := New(ctx, opts, func(string) Source { return &timingSource{} }, func(_ context.Context, user, _ string) (string, error) { return user, nil }, func(_ context.Context, sid, _ string, events []Wire, replayed bool, ack func(bool)) error {
		for _, event := range events {
			if event["type"] == "log:delta" {
				ch <- delivery{sid, replayed, ack != nil}
				break
			}
		}
		return nil
	}, func(string) {})
	defer m.Close()
	for _, user := range []string{"owner", "viewer"} {
		if err := m.Subscribe(ctx, user, user, "s1", Scope{Context: user == "owner", Tokens: true}, 0); err != nil {
			t.Fatal(err)
		}
	}
	receiveDelivery := func() delivery {
		select {
		case d := <-ch:
			return d
		case <-time.After(2 * time.Second):
			t.Fatal("missing delta")
			return delivery{}
		}
	}
	for i := 0; i < 2; i++ {
		d := receiveDelivery()
		if !d.replayed || d.observed {
			t.Fatal("replay measured", d)
		}
	}
	add(2)
	m.mu.Lock()
	s := m.sessions["s1"]
	m.mu.Unlock()
	s.wake <- struct{}{}
	for i := 0; i < 2; i++ {
		d := receiveDelivery()
		if d.replayed || d.observed != (d.sid == "owner") {
			t.Fatal("incorrect live observer", d)
		}
	}
}

func TestQuerySharesActorAndPreservesViewerRepair(t *testing.T) {
	mini := miniredis.RunT(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	source := &testSource{}
	created := 0
	m := New(ctx, &redis.Options{Addr: mini.Addr()}, func(string) Source { created++; return source }, func(context.Context, string, string) (string, error) { return "owner", nil }, func(context.Context, string, string, []Wire, bool, func(bool)) error { return nil }, func(string) {})
	defer m.Close()
	value, err := m.Query(ctx, "s1", func(s Source) (any, bool, error) { return s == source, false, nil })
	if err != nil || value != true {
		t.Fatal(value, err)
	}
	if err := m.Subscribe(ctx, "viewer", "user", "s1", Scope{Context: true}, 0); err != nil {
		t.Fatal(err)
	}
	m.mu.Lock()
	actor := m.sessions["s1"]
	m.mu.Unlock()
	_, found, err := m.QueryExisting(ctx, "s1", func(s Source) (any, bool, error) {
		if created != 1 || s != source || len(actor.subs) != 1 {
			t.Errorf("query changed source/viewer: created=%d same=%v viewers=%d", created, s == source, len(actor.subs))
			return nil, false, context.Canceled
		}
		actor.subs["viewer"].position = "old-position"
		return nil, true, nil
	})
	if err != nil || !found {
		t.Fatal(found, err)
	}
	_, err = m.Query(ctx, "s1", func(Source) (any, bool, error) {
		if len(actor.subs) != 1 || actor.subs["viewer"].position == "old-position" {
			t.Error("metadata rewrite did not reset the existing viewer")
		}
		return nil, false, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	cancelled, stop := context.WithCancel(ctx)
	stop()
	if _, err := m.Query(cancelled, "s1", func(Source) (any, bool, error) { t.Error("cancelled query ran"); return nil, false, nil }); err == nil {
		t.Fatal("cancelled query succeeded")
	}
}

func TestBeginSubscribeKeepsUnsubscribeOrder(t *testing.T) {
	mini := miniredis.RunT(t)
	source := &blockedInitialSource{entered: make(chan struct{}), release: make(chan struct{})}
	m := New(context.Background(), &redis.Options{Addr: mini.Addr()}, func(string) Source { return source }, func(context.Context, string, string) (string, error) { return "owner", nil }, func(context.Context, string, string, []Wire, bool, func(bool)) error { return nil }, func(string) {})
	defer m.Close()
	wait, err := m.BeginSubscribe(context.Background(), "viewer", "owner", "session", Scope{Context: true}, 0)
	if err != nil {
		t.Fatal(err)
	}
	<-source.entered
	m.Unsubscribe("viewer", "session")
	close(source.release)
	if err := wait(); err != nil {
		t.Fatal(err)
	}
	_, err = m.Query(context.Background(), "session", func(Source) (any, bool, error) {
		m.mu.Lock()
		defer m.mu.Unlock()
		if len(m.sessions["session"].subs) != 0 {
			t.Error("unsubscribe ran before subscription was registered")
		}
		return nil, false, nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestReconnectResumesAfterDeliveredCursor(t *testing.T) {
	mini := miniredis.RunT(t)
	ctx := context.Background()
	source := &testSource{records: []Wire{
		{"kind": "message", "log_seq": uint64(1), "events": []Wire{{"type": "turn:snapshot", "payload": Wire{"turn": "t1"}}}},
		{"kind": "message", "log_seq": uint64(2), "events": []Wire{{"type": "turn:snapshot", "payload": Wire{"turn": "t2"}}}},
		{"kind": "message", "log_seq": uint64(3), "events": []Wire{{"type": "turn:snapshot", "payload": Wire{"turn": "t3"}}}},
	}}
	delivered := make(chan []Wire, 16)
	m := New(ctx, &redis.Options{Addr: mini.Addr()}, func(string) Source { return source }, func(context.Context, string, string) (string, error) { return "owner", nil }, func(_ context.Context, _, _ string, events []Wire, _ bool, _ func(bool)) error {
		delivered <- events
		return nil
	}, func(string) {})
	defer m.Close()
	if err := m.Subscribe(ctx, "a", "u", "s1", Scope{Context: true}, 2); err != nil {
		t.Fatal(err)
	}
	events := receive(t, delivered)
	if len(events) != 2 || events[0]["type"] != "log:retract" {
		t.Fatalf("events=%v", events)
	}
	if record := events[1]; record["type"] != "log:record" || number(record["log_seq"]) != 3 {
		t.Fatalf("replay resent delivered history: %v", record)
	}
}

func TestInitialReplayDoesNotTripSlowSubscriberBudget(t *testing.T) {
	mini := miniredis.RunT(t)
	ctx := context.Background()
	source := &testSource{records: []Wire{{"kind": "message", "log_seq": uint64(1), "events": []Wire{{"type": "turn:snapshot", "payload": Wire{"turn": strings.Repeat("x", 9<<20)}}}}}}
	delivered := make(chan []Wire, 4)
	dropped := make(chan string, 4)
	m := New(ctx, &redis.Options{Addr: mini.Addr()}, func(string) Source { return source }, func(context.Context, string, string) (string, error) { return "owner", nil }, func(_ context.Context, _, _ string, events []Wire, _ bool, _ func(bool)) error {
		delivered <- events
		return nil
	}, func(sid string) { dropped <- sid })
	defer m.Close()
	if err := m.Subscribe(ctx, "a", "u", "s1", Scope{Context: true}, 0); err != nil {
		t.Fatal(err)
	}
	receive(t, delivered)
	select {
	case sid := <-dropped:
		t.Fatalf("replay dropped subscriber %s", sid)
	default:
	}
}

type closedSource struct {
	testSource
	closed uint64
}

func (s *closedSource) Closed() uint64 { return s.closed }

func TestResumedSubscriptionSkipsSettledDeltas(t *testing.T) {
	mini := miniredis.RunT(t)
	ctx := context.Background()
	opts := &redis.Options{Addr: mini.Addr()}
	r := redis.NewClient(opts)
	defer r.Close()
	raw, _ := json.Marshal(Wire{"session_id": "s1", "kind": "llm_delta", "step_log_seq": 1, "delta_seq": 5, "payload": Wire{"content": "stale"}})
	if err := r.XAdd(ctx, &redis.XAddArgs{Stream: key("s1"), Values: map[string]any{"payload": string(raw)}}).Err(); err != nil {
		t.Fatal(err)
	}
	source := &closedSource{testSource: testSource{records: []Wire{{"kind": "message", "log_seq": uint64(3), "events": []Wire{}}}}, closed: 2}
	delivered := make(chan []Wire, 16)
	m := New(ctx, opts, func(string) Source { return source }, func(context.Context, string, string) (string, error) { return "owner", nil }, func(_ context.Context, _, _ string, events []Wire, _ bool, _ func(bool)) error {
		delivered <- events
		return nil
	}, func(string) {})
	defer m.Close()
	if err := m.Subscribe(ctx, "a", "u", "s1", Scope{Context: true, Tokens: true}, 2); err != nil {
		t.Fatal(err)
	}
	retracts := 0
	for _, event := range receive(t, delivered) {
		if event["type"] == "log:retract" {
			retracts++
		}
	}
	if retracts != 1 {
		t.Fatalf("settled delta rebuilt the overlay: %d retracts", retracts)
	}
}

func TestReplayBytesDoNotCountAgainstLiveBudget(t *testing.T) {
	dropped := make(chan string, 1)
	m := &Manager{drop: func(sid string) { dropped <- sid }}
	sub := &subscription{sid: "a", queue: make(chan batch, 4), consumed: make(chan int64, 4), replayed: true}
	s := &session{manager: m, subs: map[string]*subscription{"a": sub}}
	replay := []Wire{{"type": "log:record", "payload": Wire{"blob": strings.Repeat("x", 9<<20)}}}
	if err := s.enqueue(sub, replay); err != nil {
		t.Fatal(err)
	}
	if sub.bytes != 0 {
		t.Fatalf("replay counted %d bytes against the live budget", sub.bytes)
	}
	sub.replayed = false
	if err := s.enqueue(sub, []Wire{{"type": "log:delta"}}); err != nil {
		t.Fatalf("live event dropped while replay is in flight: %v", err)
	}
	select {
	case sid := <-dropped:
		t.Fatalf("dropped %s", sid)
	default:
	}
	if len(sub.queue) != 2 {
		t.Fatalf("queued %d batches, want 2", len(sub.queue))
	}
	if sub.bytes <= 0 {
		t.Fatal("live bytes were not accounted")
	}
}

func TestSubscribePreparationResetsExistingRepairPositions(t *testing.T) {
	active := &subscription{position: "10-0"}
	s := &session{subs: map[string]*subscription{"other-connection": active}}
	err := s.install(command{
		sid: "status-client", ctx: context.Background(),
		options: SubscribeOptions{Prepare: func(context.Context, Source) (bool, error) {
			return true, context.DeadlineExceeded
		}},
	})
	if err != context.DeadlineExceeded || active.position != "" {
		t.Fatalf("rebuilt history must reset existing viewers even if setup fails, got %q and %v", active.position, err)
	}
}
