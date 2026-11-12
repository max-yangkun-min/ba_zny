package runner

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/redis/go-redis/v9"
)

func redisFixture(t *testing.T) (Redis, func()) {
	t.Helper()
	server, err := miniredis.Run()
	if err != nil {
		t.Fatal(err)
	}
	client := redis.NewClient(&redis.Options{Addr: server.Addr()})
	r := Redis{Client: client}
	if err = r.Init(context.Background()); err != nil {
		t.Fatal(err)
	}
	return r, func() { client.Close(); server.Close() }
}
func historyFixture(t *testing.T) (string, string) {
	t.Helper()
	workspace := t.TempDir()
	sid := "s1"
	root := filepath.Join(workspace, sid, ".blade", "history")
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, sid, "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	return workspace, root
}
func TestRunClaimRecoveryAndCommandAck(t *testing.T) {
	ctx := context.Background()
	r, closeRedis := redisFixture(t)
	defer closeRedis()
	workspace, root := historyFixture(t)
	req := RunRequest{SessionID: "s1", RunID: "r1", UserID: "u1", Kind: "start"}
	if _, err := r.SubmitRun(ctx, req); err != nil {
		t.Fatal(err)
	}
	claims, err := r.ClaimNew(ctx, "runner-a", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claim: %v %d", err, len(claims))
	}
	handle, err := r.StartClaim(ctx, workspace, "runner-a", 1, claims[0], json.RawMessage(`{"model":"test"}`))
	if err != nil {
		t.Fatal(err)
	}
	if handle == nil {
		t.Fatal("run did not start")
	}
	if err = (&Lease{Redis: r, SessionID: "s2", RunnerID: "runner-b", UserID: "u1"}).Acquire(ctx, 1); !errors.Is(err, ErrUserLimit) {
		t.Fatalf("capacity: %v", err)
	}
	cmd := Command{ID: "cmd-1", Kind: "AppendInput", Payload: json.RawMessage(`{"text":"hi"}`)}
	if _, err = r.SendCommand(ctx, "s1", cmd); err != nil {
		t.Fatal(err)
	}
	count := 0
	build := func(Command) (sessions.Entry, error) { count++; return sessions.Entry{Kind: "message", ID: "m1"}, nil }
	if err = handle.ApplyCommands(ctx, build); err != nil {
		t.Fatal(err)
	}
	if err = handle.ApplyCommands(ctx, build); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("command executed %d times", count)
	}
	if err = handle.writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err = r.Client.Del(ctx, leaseKey("s1")).Err(); err != nil {
		t.Fatal(err)
	}
	if err = r.Client.XAdd(ctx, &redis.XAddArgs{Stream: pendingRuns, Values: map[string]any{"payload": `{"session_id":"s1","run_id":"r1","user_id":"u1","kind":"start"}`}}).Err(); err != nil {
		t.Fatal(err)
	}
	stale, err := r.ClaimNew(ctx, "runner-b", 1)
	if err != nil || len(stale) != 1 {
		t.Fatalf("reclaim: %v %d", err, len(stale))
	}
	resumed, err := r.StartClaim(ctx, workspace, "runner-b", 1, stale[0], nil)
	if err != nil || resumed != nil {
		t.Fatalf("recovered run: %v %v", resumed, err)
	}
	entries, err := sessions.Read(filepath.Join(root, "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	starts, ends := 0, 0
	for _, e := range entries {
		if e.Kind == "run_start" {
			starts++
		}
		if e.Kind == "run_end" {
			ends++
		}
	}
	if starts != 1 || ends != 0 {
		t.Fatalf("run records: start=%d end=%d", starts, ends)
	}
}
func TestLeaseExpiresAndRebuilds(t *testing.T) {
	ctx := context.Background()
	r, done := redisFixture(t)
	defer done()
	lease := Lease{Redis: r, SessionID: "s1", RunnerID: "a", UserID: "u"}
	if err := lease.Acquire(ctx, 1); err != nil {
		t.Fatal(err)
	}
	if err := r.Client.Del(ctx, leaseKey("s1")).Err(); err != nil {
		t.Fatal(err)
	}
	if err := lease.Renew(ctx, 1); err != nil {
		t.Fatal(err)
	}
	if owner, err := r.LeaseOwner(ctx, "s1"); err != nil || owner != "a|u" {
		t.Fatalf("owner: %q %v", owner, err)
	}
	if err := lease.Release(ctx); err != nil {
		t.Fatal(err)
	}
	if owner, err := r.LeaseOwner(ctx, "s1"); err != nil || owner != "" {
		t.Fatalf("released: %q %v", owner, err)
	}
}

func TestClaimStaleWithoutRunStart(t *testing.T) {
	ctx := context.Background()
	r, done := redisFixture(t)
	defer done()
	_, err := r.SubmitRun(ctx, RunRequest{SessionID: "s1", RunID: "r1", UserID: "u1", Kind: "start"})
	if err != nil {
		t.Fatal(err)
	}
	first, err := r.ClaimNew(ctx, "runner-a", 1)
	if err != nil || len(first) != 1 {
		t.Fatalf("first claim: %v %d", err, len(first))
	}
	if err = r.Heartbeat(ctx, "runner-a"); err != nil {
		t.Fatal(err)
	}
	if live, err := r.ClaimStale(ctx, "runner-b", 0, 1); err != nil || len(live) != 0 {
		t.Fatalf("claimed from live runner: %v %+v", err, live)
	}
	if err = r.Client.Del(ctx, runnerKey("runner-a")).Err(); err != nil {
		t.Fatal(err)
	}
	reclaimed, err := r.ClaimStale(ctx, "runner-b", 0, 1)
	if err != nil {
		t.Fatal(err)
	}
	if len(reclaimed) != 1 || reclaimed[0].ID != first[0].ID {
		t.Fatalf("reclaim: %+v", reclaimed)
	}
	if err = r.AckRun(ctx, reclaimed[0].ID); err != nil {
		t.Fatal(err)
	}
	if size, err := r.Client.XLen(ctx, pendingRuns).Result(); err != nil || size != 0 {
		t.Fatalf("acknowledged stream length %d: %v", size, err)
	}
}

func TestBoundedStreamRejectsWithoutDroppingPending(t *testing.T) {
	ctx := context.Background()
	r, done := redisFixture(t)
	defer done()
	key := "test:bounded"
	first, err := boundedAdd(ctx, r.Client, key, 1, map[string]string{"id": "first"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = boundedAdd(ctx, r.Client, key, 1, map[string]string{"id": "second"}); !errors.Is(err, ErrQueueFull) {
		t.Fatalf("capacity error: %v", err)
	}
	messages, err := r.Client.XRange(ctx, key, "-", "+").Result()
	if err != nil || len(messages) != 1 || messages[0].ID != first {
		t.Fatalf("pending delivery was lost: %+v %v", messages, err)
	}
}

func TestHeldLeaseReleaseDoesNotWaitForRedis(t *testing.T) {
	server, err := miniredis.Run()
	if err != nil {
		t.Fatal(err)
	}
	client := redis.NewClient(&redis.Options{Addr: server.Addr(), ContextTimeoutEnabled: true, DialerRetries: 1})
	defer client.Close()
	lease := Lease{Redis: Redis{Client: client}, SessionID: "s1", RunnerID: "r1", UserID: "u1"}
	if err = lease.Acquire(context.Background(), 1); err != nil {
		t.Fatal(err)
	}
	server.Close()
	started := time.Now()
	if err = lease.Release(context.Background()); err == nil {
		t.Fatal("expected Redis outage")
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("release blocked for %v", elapsed)
	}
}

func TestDeltaCursorIsSeparateFromDurableLog(t *testing.T) {
	ctx := context.Background()
	r, done := redisFixture(t)
	defer done()
	if err := r.PublishDelta(ctx, "s1", "llm:content:delta", 4, 2, json.RawMessage(`{"content":"x"}`)); err != nil {
		t.Fatal(err)
	}
	messages, err := r.Client.XRange(ctx, eventKey("s1"), "-", "+").Result()
	if err != nil || len(messages) != 1 {
		t.Fatalf("events: %+v %v", messages, err)
	}
	raw := messages[0].Values["payload"].(string)
	var event Event
	if err = json.Unmarshal([]byte(raw), &event); err != nil {
		t.Fatal(err)
	}
	if event.LogSeq != 0 || event.StepLogSeq != 4 || event.DeltaSeq != 2 {
		t.Fatalf("mixed cursors: %+v", event)
	}
}

func TestClaimStaleLooksPastLiveEntries(t *testing.T) {
	ctx := context.Background()
	r, done := redisFixture(t)
	defer done()
	for _, runID := range []string{"r1", "r2"} {
		if _, err := r.SubmitRun(ctx, RunRequest{SessionID: "s-" + runID, RunID: runID, UserID: "u1", Kind: "start"}); err != nil {
			t.Fatal(err)
		}
	}
	live, err := r.ClaimNew(ctx, "runner-live", 1)
	if err != nil || len(live) != 1 {
		t.Fatalf("live claim: %v %d", err, len(live))
	}
	dead, err := r.ClaimNew(ctx, "runner-dead", 1)
	if err != nil || len(dead) != 1 {
		t.Fatalf("dead claim: %v %d", err, len(dead))
	}
	if err = r.Heartbeat(ctx, "runner-live"); err != nil {
		t.Fatal(err)
	}
	reclaimed, err := r.ClaimStale(ctx, "runner-b", 0, 1)
	if err != nil {
		t.Fatal(err)
	}
	if len(reclaimed) != 1 || reclaimed[0].ID != dead[0].ID {
		t.Fatalf("reclaim behind a live entry: %+v", reclaimed)
	}
}

func TestActiveSessionsUsesLeaseAndHeartbeatWithoutRenewal(t *testing.T) {
	r, done := redisFixture(t)
	defer done()
	ctx := context.Background()
	for id, owner := range map[string]string{"live": "up|u", "dead": "gone|u", "invalid": "broken", "shared": "up|u"} {
		if err := r.Client.Set(ctx, leaseKey(id), owner, time.Minute).Err(); err != nil {
			t.Fatal(err)
		}
	}
	if err := r.Heartbeat(ctx, "up"); err != nil {
		t.Fatal(err)
	}
	before := r.Client.PTTL(ctx, leaseKey("live")).Val()
	active, err := r.ActiveSessions(ctx, []string{"live", "shared", "dead", "missing", "invalid"})
	if err != nil || len(active) != 2 || !active["live"] || !active["shared"] {
		t.Fatalf("wrong active sessions %v %v", active, err)
	}
	if after := r.Client.PTTL(ctx, leaseKey("live")).Val(); after > before {
		t.Fatal("observation renewed lease")
	}
	r.Client.Del(ctx, runnerKey("up"))
	active, err = r.ActiveSessions(ctx, []string{"live"})
	if err != nil || len(active) != 0 {
		t.Fatalf("expired heartbeat considered active %v %v", active, err)
	}
	r.Client.Close()
	if _, err = r.ActiveSessions(ctx, []string{"live"}); err == nil {
		t.Fatal("Redis failure became idle")
	}
}

func TestInputBatchRetainsDurableAndStreamRequestIdentity(t *testing.T) {
	ctx := context.Background()
	queue, closeRedis := redisFixture(t)
	defer closeRedis()
	workspace, _ := historyFixture(t)
	writer, err := (HistoryWrites{Workspace: workspace, Queue: queue}).Open(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	handle := &RunHandle{writer: writer, runID: "execution", requestID: "request"}
	entries, err := handle.AppendBatch(ctx, []sessions.Entry{
		{Kind: "context", ID: "ctx", LoopName: "root", Message: json.RawMessage(`{"role":"user","content":"context"}`)},
		{Kind: "message", ID: "user", ParentID: "ctx", LoopName: "root", Message: json.RawMessage(`{"role":"user","content":"input"}`), Extra: map[string]json.RawMessage{"client_request_id": json.RawMessage(`"request"`)}},
	})
	if err != nil {
		t.Fatal(err)
	}
	records, err := queue.Client.XRange(ctx, eventKey("s1"), "-", "+").Result()
	if err != nil || len(records) != 2 {
		t.Fatalf("%+v %v", records, err)
	}
	for i, record := range records {
		var event Event
		if err := json.Unmarshal([]byte(record.Values["payload"].(string)), &event); err != nil {
			t.Fatal(err)
		}
		var persisted sessions.Entry
		if err := json.Unmarshal(event.Payload, &persisted); err != nil {
			t.Fatal(err)
		}
		if event.LogSeq != uint64(i+1) || event.Kind != entries[i].Kind || persisted.ID != entries[i].ID || event.ProducedAt == "" {
			t.Fatalf("event mismatch: %+v %+v", event, persisted)
		}
		if i == 1 && (string(persisted.Extra["input_run_id"]) != `"execution"` || string(persisted.Extra["client_request_id"]) != `"request"` || persisted.ParentID != "ctx") {
			t.Fatal("batch lost input identity", persisted)
		}
	}
}
