package runner

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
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
	if err = r.Client.XAdd(ctx, &redis.XAddArgs{Stream: defaultPendingRuns, Values: map[string]any{"payload": `{"session_id":"s1","run_id":"r1","user_id":"u1","kind":"start"}`}}).Err(); err != nil {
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
func TestLeaseRenewalKeepsQuotaAndFencesReplacement(t *testing.T) {
	ctx := context.Background()
	r, done := redisFixture(t)
	defer done()
	lease := Lease{Redis: r, SessionID: "s1", RunnerID: "a", UserID: "u"}
	if err := lease.Acquire(ctx, 1); err != nil {
		t.Fatal(err)
	}
	first := lease.token
	// Simulate the original quota score aging out while the session is still owned.
	if err := r.Client.ZAdd(ctx, userLeaseKey("u"), redis.Z{Score: 1, Member: "s1"}).Err(); err != nil {
		t.Fatal(err)
	}
	if err := lease.renew(ctx); err != nil {
		t.Fatal(err)
	}
	score, err := r.Client.ZScore(ctx, userLeaseKey("u"), "s1").Result()
	if err != nil || score < float64(time.Now().Add(leaseTTL-time.Second).UnixMilli()) || lease.token != first {
		t.Fatalf("renewal lost quota or changed token: %v %v", score, err)
	}
	other := Lease{Redis: r, SessionID: "s2", RunnerID: "b", UserID: "u"}
	if err := other.Acquire(ctx, 1); !errors.Is(err, ErrUserLimit) {
		t.Fatalf("quota: %v", err)
	}
	if err := r.Client.Del(ctx, leaseKey("s1")).Err(); err != nil {
		t.Fatal(err)
	}
	if err := lease.renew(ctx); !errors.Is(err, ErrLeaseLost) {
		t.Fatalf("renew after expiry: %v", err)
	}
	sameOwner := Lease{Redis: r, SessionID: "s1", RunnerID: "a", UserID: "u"}
	if err := sameOwner.Acquire(ctx, 1); err != nil {
		t.Fatal(err)
	}
	if sameOwner.token == first {
		t.Fatal("claim token reused")
	}
	if err := lease.Release(ctx); err != nil {
		t.Fatal(err)
	}
	if raw, err := r.leaseValue(ctx, "s1"); err != nil || raw != sameOwner.value() {
		t.Fatalf("stale release deleted replacement: %q %v", raw, err)
	}
}

func TestLeaseLostBeforeDurableStartReturnsClaimOnce(t *testing.T) {
	ctx := context.Background()
	r, done := redisFixture(t)
	defer done()
	workspace, _ := historyFixture(t)
	req := RunRequest{SessionID: "s1", UserID: "u", RunID: "r", Kind: "start"}
	if _, err := r.SubmitRun(ctx, req); err != nil {
		t.Fatal(err)
	}
	claims, err := r.ClaimNew(ctx, "owner", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claim: %v %v", claims, err)
	}
	claim := claims[0]
	handle, err := r.StartClaim(ctx, workspace, "owner", 1, claim, json.RawMessage(`{"session_id":"s1","user_id":"u"}`), func(ctx context.Context, _ []sessions.Entry, _ *sessions.Writer) error {
		return r.Client.Del(ctx, leaseKey("s1")).Err()
	})
	if handle != nil || !errors.Is(err, ErrLeaseLost) {
		t.Fatalf("start: %v %v", handle, err)
	}
	if err := r.ReturnRun(ctx, claim, "owner"); err != nil {
		t.Fatal(err)
	}
	if n, err := r.Client.XLen(ctx, defaultPendingRuns).Result(); err != nil || n != 1 {
		t.Fatalf("return retry: %v %v", n, err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	if started, ended := runState(history.Entries, "r"); started || ended {
		t.Fatal("lost claim wrote a run")
	}
}

func TestLeaseLostAfterAdmissionPersistsOneTerminal(t *testing.T) {
	ctx := context.Background()
	r, done := redisFixture(t)
	defer done()
	workspace, _ := historyFixture(t)
	req := RunRequest{SessionID: "s1", UserID: "u", RunID: "r", Kind: "start"}
	if _, err := r.SubmitRun(ctx, req); err != nil {
		t.Fatal(err)
	}
	claims, err := r.ClaimNew(ctx, "owner", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claim: %v %v", claims, err)
	}
	h, err := r.StartClaim(ctx, workspace, "owner", 1, claims[0], json.RawMessage(`{"session_id":"s1","user_id":"u"}`))
	if err != nil {
		t.Fatal(err)
	}
	if err := r.Client.Del(ctx, leaseKey("s1")).Err(); err != nil {
		t.Fatal(err)
	}
	other := Lease{Redis: r, SessionID: "s1", RunnerID: "replacement", UserID: "u"}
	if err := other.Acquire(ctx, 1); err != nil {
		t.Fatal(err)
	}
	if err := h.AppendEnd(ctx, sessions.RunOutcome{Status: "completed"}); err != nil {
		t.Fatal(err)
	}
	if !errors.Is(context.Cause(h.Context()), ErrLeaseLost) {
		t.Fatal("work context was not canceled")
	}
	if err := h.Close(ctx); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	ends := 0
	for _, entry := range history.Entries {
		if entry.Kind == "run_end" {
			ends++
			if string(entry.Extra["finish_reason"]) != `"lease_lost"` {
				t.Fatalf("wrong terminal: %+v", entry)
			}
		}
	}
	if ends != 1 {
		t.Fatalf("terminal count: %d", ends)
	}
	if raw, err := r.leaseValue(ctx, "s1"); err != nil || raw != other.value() {
		t.Fatalf("replacement lease: %q %v", raw, err)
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
	if size, err := r.Client.XLen(ctx, defaultPendingRuns).Result(); err != nil || size != 0 {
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

func TestRunBatchExternalizesTextOnlyInJournal(t *testing.T) {
	ctx := t.Context()
	queue, closeRedis := redisFixture(t)
	defer closeRedis()
	workspace, root := historyFixture(t)
	writer, err := (HistoryWrites{Workspace: workspace, Queue: queue}).Open(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	handle := &RunHandle{writer: writer, runID: "run"}
	start, err := sessions.RunStartEntry("run", json.RawMessage(`{"mode":"executing"}`))
	if err != nil {
		t.Fatal(err)
	}
	body := strings.Repeat("工具输出\r\n", 1500)
	tool, _ := json.Marshal(map[string]string{"role": "tool", "content": body})
	reply, _ := json.Marshal(map[string]string{"role": "assistant", "content": body})
	entries, err := handle.AppendBatch(ctx, []sessions.Entry{
		start, {Kind: "message", ID: "tool", Message: tool},
		{Kind: "message", ID: "reply", ParentID: "tool", Message: reply},
	})
	if err != nil || !bytes.Equal(entries[1].Message, tool) {
		t.Fatal("runner did not receive the literal tool result", err)
	}
	name := fmt.Sprintf("%x.txt", sha256.Sum256([]byte(body)))
	journal, err := os.ReadFile(filepath.Join(root, "session.jsonl"))
	if err != nil || !bytes.Contains(journal, []byte("__FILE__:"+name)) || bytes.Contains(journal, tool) {
		t.Fatal("journal did not store the tool result by reference", err)
	}
	text, err := os.ReadFile(filepath.Join(root, "tool-results", name))
	if err != nil || string(text) != body {
		t.Fatal("tool result asset differs from the original", err)
	}
	events, err := queue.Client.XRange(ctx, eventKey("s1"), "-", "+").Result()
	if err != nil || len(events) != 3 {
		t.Fatal("expected three Redis records", err)
	}
	var event Event
	var streamed sessions.Entry
	if json.Unmarshal([]byte(events[1].Values["payload"].(string)), &event) != nil ||
		json.Unmarshal(event.Payload, &streamed) != nil || !bytes.Equal(streamed.Message, tool) {
		t.Fatal("Redis did not receive the literal tool result")
	}
	history, err := writer.History()
	if err != nil || len(history.Entries) != 3 || !bytes.Equal(history.Entries[1].Message, tool) {
		t.Fatal("writer history did not restore the tool result", err)
	}
	display, err := sessions.ReadRootDisplayHistoryAt(ctx, workspace, "s1")
	if err != nil || len(display.Entries) != 2 || !bytes.Equal(display.Entries[0].Message, tool) {
		t.Fatal("display history did not restore the tool result", err)
	}
	messages, err := sessions.ReadMessageHistory(ctx, workspace, "s1", sessions.MessageHistoryQuery{}, true,
		func(entry sessions.Entry, _ bool) ([]byte, error) { return entry.Message, nil })
	if err != nil || len(messages) != 2 || !bytes.Equal(messages[0], tool) {
		t.Fatal("message history did not restore the tool result", err)
	}
	if err := handle.appendEnd(ctx, sessions.RunOutcome{Status: "completed"}); err != nil {
		t.Fatal(err)
	}
	raw, err := writer.Entries()
	var output string
	if err != nil || len(raw) != 4 || json.Unmarshal(raw[3].Extra["output"], &output) != nil || output != body {
		t.Fatal("run_end.output differs from the literal assistant text", err)
	}
}

func TestPreparationBudgetSurvivesReclaimAndIgnoresNormalWait(t *testing.T) {
	ctx := context.Background()
	queue, closeRedis := redisFixture(t)
	defer closeRedis()
	workspace, _ := historyFixture(t)
	claim := PendingRun{Request: RunRequest{SessionID: "s1", RunID: "r1", UserID: "u1", Kind: "start"}}
	key := preparationBudgetKey(claim.Request.RunID)
	begin := func() {
		t.Helper()
		timeout, settled, err := queue.BeginPreparation(ctx, workspace, claim)
		if timeout != 25*time.Second || settled || err != nil {
			t.Fatalf("begin preparation = %v, %v, %v", timeout, settled, err)
		}
	}
	begin()
	if _, exhausted, err := queue.FinishPreparationAttempt(ctx, claim.Request.RunID, true); exhausted || err != nil {
		t.Fatalf("normal wait: %v, %v", exhausted, err)
	}
	if queue.Client.HExists(ctx, key, "deadline_unix_ms").Val() || queue.Client.HGet(ctx, key, "attempts").Val() != "0" {
		t.Fatal("normal wait was charged")
	}
	begin()
	if ttl := queue.Client.TTL(ctx, key).Val(); ttl != -1 {
		t.Fatalf("budget expires: %v", ttl)
	}
	// Simulate a process exiting before its first failure was recorded, and a
	// replacement claiming the delivery ten minutes later.
	if err := queue.Client.HSet(ctx, key, "attempt_started_ms", time.Now().Add(-10*time.Minute).UnixMilli()).Err(); err != nil {
		t.Fatal(err)
	}
	claim.Reclaimed = true
	if _, _, err := queue.BeginPreparation(ctx, workspace, claim); !errors.Is(err, ErrPreparationBudget) {
		t.Fatalf("reclaimed attempt reset its budget: %v", err)
	}
}

func TestRejectedClaimUsesFailedEndAsEvidenceAndRepairsPartialWrite(t *testing.T) {
	for _, partial := range []bool{false, true} {
		name := "complete"
		if partial {
			name = "partial"
		}
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			queue, closeRedis := redisFixture(t)
			defer closeRedis()
			workspace, root := historyFixture(t)
			claim := PendingRun{Request: RunRequest{SessionID: "s1", RunID: "r1", UserID: "u1", Kind: "start",
				Input: &ChatInput{ClientRequestID: "request-1", StartReason: "user"}}}
			if _, err := queue.SubmitRun(ctx, claim.Request); err != nil {
				t.Fatal(err)
			}
			claims, err := queue.ClaimNew(ctx, "runner", 1)
			if err != nil || len(claims) != 1 {
				t.Fatalf("claim: %+v, %v", claims, err)
			}
			claim.ID = claims[0].ID
			writer, err := sessions.OpenWriter(workspace, "s1", nil)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := writer.Append(ctx, sessions.Entry{Kind: "session_header", ID: "s1"}); err != nil {
				t.Fatal(err)
			}
			if partial {
				start, err := sessions.RunStartEntry("r1", json.RawMessage(`{"session_id":"s1","user_id":"u1"}`))
				if err != nil {
					t.Fatal(err)
				}
				start.Extra["pre_llm_rejected"] = json.RawMessage(`true`)
				start.Extra["client_request_id"] = quoted("request-1")
				start.Extra["error_code"] = quoted("context-read-failed")
				start.Extra["user_message"] = quoted("无法读取指令")
				if _, err := writer.Append(ctx, start); err != nil {
					t.Fatal(err)
				}
			}
			if err := writer.Close(); err != nil {
				t.Fatal(err)
			}
			evidence, err := sessions.ReadRequestEvidenceAt(workspace, "s1", "request-1")
			if err != nil || evidence.Status != "not_found" {
				t.Fatalf("premature rejection evidence: %+v, %v", evidence, err)
			}
			if partial {
				file, err := os.OpenFile(filepath.Join(root, "session.jsonl"), os.O_APPEND|os.O_WRONLY, 0)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := file.WriteString(`{"kind":"run_end"`); err != nil {
					t.Fatal(err)
				}
				if err := file.Close(); err != nil {
					t.Fatal(err)
				}
				owner, err := queue.StartClaim(ctx, workspace, "runner", 1, claim, json.RawMessage(`{"model":"fixed"}`))
				if owner != nil || err != nil {
					t.Fatalf("partial rejection admitted: %v, %v", owner, err)
				}
			} else {
				if _, _, err := queue.BeginPreparation(ctx, workspace, claim); err != nil {
					t.Fatal(err)
				}
				if err := queue.FailClaim(ctx, workspace, claim, "context-read-failed", "无法读取指令"); err != nil {
					t.Fatal(err)
				}
			}
			evidence, err = sessions.ReadRequestEvidenceAt(workspace, "s1", "request-1")
			if err != nil || evidence.Status != "consumed" || evidence.ExecutionID != "r1" || !evidence.PreLLMRejected {
				t.Fatalf("missing durable rejection evidence: %+v, %v", evidence, err)
			}
			if _, settled, err := queue.BeginPreparation(ctx, workspace, claim); !settled || err != nil {
				t.Fatalf("old delivery was not discarded: %v, %v", settled, err)
			}
			if queue.Client.Exists(ctx, preparationBudgetKey("r1")).Val() != 0 {
				t.Fatal("terminal run retained a preparation budget")
			}
			result, err := sessions.ReadRunResultAt(workspace, "s1", "r1")
			if err != nil || result == nil || string(result.Extra["error_code"]) != string(quoted("context-read-failed")) {
				t.Fatalf("rejection reason was lost: %+v, %v", result, err)
			}
		})
	}
}

type ackFault struct {
	r         Redis
	committed bool
	triggered bool
}

func (f *ackFault) DialHook(next redis.DialHook) redis.DialHook { return next }
func (f *ackFault) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return next
}
func (f *ackFault) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, cmd redis.Cmder) error {
		args := cmd.Args()
		if cmd.Name() != "evalsha" || args[1] != ackIfOwner.Hash() || f.triggered {
			return next(ctx, cmd)
		}
		f.triggered = true
		if f.committed {
			if err := next(ctx, cmd); err != nil {
				return err
			}
		}
		if err := f.r.Client.Del(ctx, leaseKey("s1")).Err(); err != nil {
			return err
		}
		if f.committed {
			return errors.New("injected ACK reply loss")
		}
		return next(ctx, cmd)
	}
}

func TestLeaseLossAtAdmissionAck(t *testing.T) {
	for _, committed := range []bool{false, true} {
		t.Run(map[bool]string{false: "pending", true: "ack-committed"}[committed], func(t *testing.T) {
			ctx := context.Background()
			r, done := redisFixture(t)
			defer done()
			workspace, _ := historyFixture(t)
			if err := ackIfOwner.Load(ctx, r.Client).Err(); err != nil {
				t.Fatal(err)
			}
			fault := &ackFault{r: r, committed: committed}
			r.Client.AddHook(fault)
			req := RunRequest{SessionID: "s1", UserID: "u", RunID: "r", Kind: "start"}
			if _, err := r.SubmitRun(ctx, req); err != nil {
				t.Fatal(err)
			}
			claims, err := r.ClaimNew(ctx, "owner", 1)
			if err != nil || len(claims) != 1 {
				t.Fatalf("claim: %v %v", claims, err)
			}
			h, err := r.StartClaim(ctx, workspace, "owner", 1, claims[0], json.RawMessage(`{"session_id":"s1","user_id":"u"}`))
			if h != nil || !errors.Is(err, ErrLeaseLost) || !fault.triggered {
				t.Fatalf("start: %v %v", h, err)
			}
			if n, err := r.Client.XLen(ctx, defaultPendingRuns).Result(); err != nil || n != 0 {
				t.Fatalf("original delivery: %v %v", n, err)
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			if committed {
				recovery, err := RecoveryRequest(history)
				if err != nil || recovery.RunID != req.RunID {
					t.Fatalf("lost ACK recovery: %+v %v", recovery, err)
				}
			} else {
				state := sessions.ActiveBusinessRun(history)
				if state == nil || state.Kind != "run_end" || string(state.Extra["finish_reason"]) != `"lease_lost"` {
					t.Fatalf("missing lost lease terminal: %+v", state)
				}
			}
		})
	}
}

func TestRealRedisAdmissionRenewsAcrossOriginalTTL(t *testing.T) {
	endpoint := os.Getenv("BLADE_TEST_REDIS_URL")
	if endpoint == "" {
		t.Skip("requires isolated Redis via BLADE_TEST_REDIS_URL")
	}
	options, err := redis.ParseURL(endpoint)
	if err != nil {
		t.Fatal("invalid isolated test Redis URL")
	}
	r := NewRedisClient(*options)
	t.Cleanup(func() { r.Client.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 38*time.Second)
	defer cancel()
	if err := r.Init(ctx); err != nil {
		t.Fatal(err)
	}
	workspace, _ := historyFixture(t)
	if _, err := r.SubmitRun(ctx, RunRequest{SessionID: "s1", UserID: "u", RunID: "r", Kind: "start"}); err != nil {
		t.Fatal(err)
	}
	claims, err := r.ClaimNew(ctx, "owner", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claim: %v %v", claims, err)
	}
	h, err := r.StartClaim(ctx, workspace, "owner", 1, claims[0], json.RawMessage(`{"session_id":"s1","user_id":"u"}`), func(ctx context.Context, _ []sessions.Entry, _ *sessions.Writer) error {
		select {
		case <-ctx.Done():
			return context.Cause(ctx)
		case <-time.After(leaseTTL + time.Second):
		}
		concurrent := Lease{Redis: r, SessionID: "s2", UserID: "u", RunnerID: "other"}
		if err := concurrent.Acquire(ctx, 1); !errors.Is(err, ErrUserLimit) {
			t.Fatalf("quota expired during preparation: %v", err)
		}
		ttl, err := r.Client.PTTL(ctx, leaseKey("s1")).Result()
		if err != nil || ttl < 20*time.Second {
			t.Fatalf("lease TTL was not renewed: %v %v", ttl, err)
		}
		return nil
	})
	if err != nil || h == nil {
		t.Fatalf("start: %v %v", h, err)
	}
	if err := h.End(ctx, "completed", "completed"); err != nil {
		t.Fatal(err)
	}
}
