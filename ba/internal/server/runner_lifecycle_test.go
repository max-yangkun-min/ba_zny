package server

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"os"
	"path/filepath"
	"testing"
	"time"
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
	writer, err := writes.Open(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	start, _ := sessions.RunStartEntry("recoverable", json.RawMessage(`{"branch_tip":""}`))
	start.Extra["recovery_request"], _ = json.Marshal(runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "recoverable", Kind: "start"})
	if _, err = writer.Append(ctx, start); err != nil {
		t.Fatal(err)
	}
	if err = writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err = c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	maintenance := RunnerMaintenance{Consumer: c, Writes: writes}
	now := time.Now()
	if count, err := maintenance.DetectOrphans(ctx, now); err != nil || count != 0 {
		t.Fatalf("initial scan: %d %v", count, err)
	}
	if count, err := maintenance.DetectOrphans(ctx, now.Add(2*time.Minute)); err != nil || count != 1 {
		t.Fatalf("recovery scan: %d %v", count, err)
	}
	pending := pendingQueueRuns(t, writes.Queue)
	if len(pending) != 1 || pending[0].Kind != "recover" || pending[0].RunID != "recoverable" {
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
