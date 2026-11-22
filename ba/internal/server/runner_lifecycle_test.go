package server

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/redis/go-redis/v9"
)

func TestRunnerOrphanGapAndCleanupGuard(t *testing.T) {
	c, writes := finalizationFixture(t)
	ctx := context.Background()
	appendFinalizationRun(t, c, "r1", false)
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	m := RunnerMaintenance{Consumer: c, Writes: writes}
	start := time.Now()
	check := func(now time.Time, want int) {
		t.Helper()
		count, err := m.DetectOrphans(ctx, now)
		if err != nil || count != want {
			t.Fatalf("count=%d want=%d err=%v", count, want, err)
		}
	}
	check(start, 0)
	check(start.Add(time.Minute), 0)
	owner, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	called := false
	ok, err := WithIdleRunnerSessions(c.Workspace, []string{"s1"}, func() error { called = true; return nil })
	if err != nil || ok || called {
		t.Fatal("cleanup entered owned session")
	}
	check(start.Add(119*time.Second), 0)
	owner.Close()
	check(start.Add(120*time.Second), 0)
	check(start.Add(121*time.Second), 0)
	check(start.Add(241*time.Second), 1)
	check(start.Add(242*time.Second), 0)
	h, err := sessions.ReadRootHistoryAt(c.Workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	hints := 0
	for _, e := range h.Entries {
		if e.ID == "orphan:r1" {
			hints++
		}
	}
	if hints != 1 {
		t.Fatalf("hints=%d", hints)
	}
	ok, err = WithIdleRunnerSessions(c.Workspace, []string{"s1"}, func() error {
		if w, err := sessions.OpenWriter(c.Workspace, "s1", nil); err != sessions.ErrHistoryBusy {
			if w != nil {
				w.Close()
			}
			t.Fatalf("guard was released before cleanup: %v", err)
		}
		return nil
	})
	if !ok || err != nil {
		t.Fatalf("idle cleanup: %v %v", ok, err)
	}
}

func TestRunnerMaintenanceDrainsHistoryWithoutNewRun(t *testing.T) {
	c, writes := finalizationFixture(t)
	ctx := context.Background()
	owner, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = writes.Submit(ctx, "s1", "late-finalize", "AppendRecord", runner.HistoryWrite{Record: sessions.Entry{Kind: "post_chat_followup"}}); err != nil {
		t.Fatal(err)
	}
	m := RunnerMaintenance{Consumer: c, Writes: writes}
	if err = m.DrainIdle(ctx); err != nil {
		t.Fatal(err)
	}
	entries, err := owner.Entries()
	if err != nil || len(entries) != 0 {
		t.Fatalf("busy owner was changed: entries=%v err=%v", entries, err)
	}
	owner.Close()
	if err = m.DrainIdle(ctx); err != nil {
		t.Fatal(err)
	}
	if err = m.DrainIdle(ctx); err != nil {
		t.Fatal(err)
	}
	h, err := sessions.ReadRootHistoryAt(c.Workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	count := 0
	for _, e := range h.Entries {
		if e.Kind == "post_chat_followup" {
			count++
		}
	}
	if count != 1 {
		t.Fatalf("drained records=%d", count)
	}
}

func TestRunnerMaintenanceSkipsHistoriesWithoutPendingCommands(t *testing.T) {
	c, writes := finalizationFixture(t)
	ctx := context.Background()
	id, err := writes.Queue.SendCommand(ctx, "s1", runner.Command{ID: "done", Kind: "AppendRecord", Payload: json.RawMessage(`{}`)})
	if err != nil {
		t.Fatal(err)
	}
	if err = writes.Queue.AckCommand(ctx, "s1", id); err != nil {
		t.Fatal(err)
	}
	if _, err = c.DB.Exec(`INSERT INTO sessions(id,status) VALUES('old-without-workspace','completed')`); err != nil {
		t.Fatal(err)
	}
	m := RunnerMaintenance{Consumer: c, Writes: writes}
	if err = m.DrainIdle(ctx); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"session.jsonl", ".session.jsonl.lock"} {
		_, err = os.Stat(filepath.Join(c.Workspace, "s1", ".blade", "history", name))
		if !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("empty backlog touched %s: %v", name, err)
		}
	}
}

func TestRunnerOrphanSubmitsDurableRecoveryWithoutInterruptingTask(t *testing.T) {
	c, writes := finalizationFixture(t)
	ctx := context.Background()
	if endpoint := os.Getenv("BLADE_TEST_REDIS_URL"); endpoint != "" {
		options, err := redis.ParseURL(endpoint)
		if err != nil {
			t.Fatal("invalid isolated test Redis URL")
		}
		client := redis.NewClient(options)
		t.Cleanup(func() { client.Close() })
		writes.Queue = runner.Redis{Client: client}
	}
	if err := writes.Queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	request := runner.RunRequest{SessionID: "s1", UserID: "u", RunID: "recoverable", Kind: "start"}
	if _, err := writes.Queue.SubmitRun(ctx, request); err != nil {
		t.Fatal(err)
	}
	claims, err := writes.Queue.ClaimNew(ctx, "lost-runner", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claim: %v %v", claims, err)
	}
	owned, err := writes.Queue.StartClaim(runner.WithClaimSetup(ctx, ctx, "original-rules"),
		c.Workspace, "lost-runner", 1, claims[0], json.RawMessage(`{"branch_tip":""}`))
	if err != nil || owned == nil {
		t.Fatalf("start: %v %v", owned, err)
	}
	marker, err := owned.Append(ctx, sessions.Entry{Kind: "chat_start_started",
		Extra: map[string]json.RawMessage{"run_id": json.RawMessage(`"recoverable"`)}})
	if err != nil {
		t.Fatal(err)
	}
	// Admission ACKed and deleted the original delivery before the owner exited.
	if err = owned.Close(ctx); err != nil {
		t.Fatal(err)
	}
	if err = c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	maintenance := RunnerMaintenance{Consumer: c, Writes: writes}
	now := time.Now()
	if count, err := maintenance.DetectOrphans(ctx, now); err != nil || count != 1 {
		t.Fatalf("initial scan: %d %v", count, err)
	}
	if count, err := maintenance.DetectOrphans(ctx, now.Add(time.Second)); err != nil || count != 0 {
		t.Fatalf("recovery scan: %d %v", count, err)
	}
	pending := pendingQueueRuns(t, writes.Queue)
	if len(pending) != 1 || pending[0].Kind != "recover" || pending[0].RunID != "recoverable" || pending[0].HandoffLogSeq != marker.LogSeq {
		t.Fatalf("recovery not queued: %+v", pending)
	}
	history, err := sessions.ReadRootHistoryAt(c.Workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range history.Entries {
		if entry.Kind == "run_end" {
			t.Fatal("recovery prematurely interrupted business waiter")
		}
	}
}

func TestRunnerOrphanCompletesPreparationRejectionBeforeRecovery(t *testing.T) {
	consumer, writes := finalizationFixture(t)
	ctx := context.Background()
	writer, err := writes.Open(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	start, err := sessions.RunStartEntry("r1", json.RawMessage(`{"session_id":"s1","user_id":"u1"}`))
	if err != nil {
		t.Fatal(err)
	}
	start.Extra["pre_llm_rejected"] = json.RawMessage(`true`)
	start.Extra["error_code"] = json.RawMessage(`"context-read-failed"`)
	start.Extra["user_message"] = json.RawMessage(`"无法读取本轮指令"`)
	start.Extra["client_request_id"] = json.RawMessage(`"request-1"`)
	if _, err := writer.Append(ctx, sessions.Entry{Kind: "session_header", ID: "s1"}); err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Append(ctx, start); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := consumer.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	maintenance := RunnerMaintenance{Consumer: consumer, Writes: writes}
	if count, err := maintenance.DetectOrphans(ctx, time.Now()); count != 1 || err != nil {
		t.Fatalf("orphan not completed: %d, %v", count, err)
	}
	evidence, err := sessions.ReadRequestEvidenceAt(writes.Workspace, "s1", "request-1")
	if err != nil || evidence.ExecutionID != "r1" || !evidence.PreLLMRejected || len(pendingQueueRuns(t, writes.Queue)) != 0 {
		t.Fatalf("orphan entered recovery: %+v, %v", evidence, err)
	}
}
