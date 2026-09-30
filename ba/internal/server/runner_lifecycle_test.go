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
		// The action still holds the guard; a new writer cannot start during cleanup.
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
	// XDEL leaves an empty stream. Neither it nor sessions without a stream
	// should cause a history open, file repair or sidecar lock creation.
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
