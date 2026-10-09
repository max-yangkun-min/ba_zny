package consumer

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/redis/go-redis/v9"
)

func endedRun(t *testing.T, c Consumer, runID string) {
	t.Helper()
	w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	start, _ := sessions.RunStartEntry(runID, json.RawMessage(`{"mode":"executing","runtime_type":"daemon"}`))
	if _, err = w.Append(context.Background(), start); err != nil {
		t.Fatal(err)
	}
	if _, err = w.Append(context.Background(), sessions.Entry{Kind: "message", ID: runID + "-assistant", Message: json.RawMessage(`{"role":"assistant","content":"done"}`)}); err != nil {
		t.Fatal(err)
	}
	end, _ := sessions.RunEndEntry(runID, sessions.RunOutcome{Status: "completed", PlanStatuses: map[string]string{"1": "done"}})
	if _, err = w.Append(context.Background(), end); err != nil {
		t.Fatal(err)
	}
	if err = w.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestFinalizationTransactionRecoveryAndWaiterExclusion(t *testing.T) {
	c, _ := fixture(t)
	ctx := context.Background()
	endedRun(t, c, "r1")
	c.ApplyTx = func(context.Context, *sql.Tx, string, sessions.Entry, func() (sessions.History, error)) error {
		return errors.New("crash before progress commit")
	}
	if err := c.Consume(ctx, "s1"); err == nil {
		t.Fatal("expected rollback")
	}
	var count int
	if err := c.DB.QueryRow(`SELECT COUNT(*) FROM session_pending_finalization`).Scan(&count); err != nil || count != 0 {
		t.Fatalf("pending=%d err=%v", count, err)
	}
	c.ApplyTx = nil
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	endedRun(t, c, "r2")
	if _, err := c.DB.Exec(`INSERT INTO session_run_waiters(session_id,run_id,owner) VALUES('s1','r2','board')`); err != nil {
		t.Fatal(err)
	}
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	var payload string
	if err := c.DB.QueryRow(`SELECT payload FROM session_pending_finalization`).Scan(&payload); err != nil {
		t.Fatal(err)
	}
	var job Finalization
	if err := json.Unmarshal([]byte(payload), &job); err != nil {
		t.Fatal(err)
	}
	if job.RunID != "r1" || job.BranchTip != "r1-assistant" || string(job.RunEnd.Extra["plan_statuses"]) != `{"1":"done"}` {
		t.Fatalf("snapshot=%+v", job)
	}
	if err := c.DB.QueryRow(`SELECT COUNT(*) FROM session_pending_finalization`).Scan(&count); err != nil || count != 1 {
		t.Fatalf("pending=%d err=%v", count, err)
	}
}

func TestFinalizerReusesResultAndHistoryCommandAfterFailedCommit(t *testing.T) {
	c, _ := fixture(t)
	ctx := context.Background()
	endedRun(t, c, "r1")
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	r := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: r.Addr()})
	defer client.Close()
	generated, applied := 0, 0
	f := Finalizer{Consumer: c, Writes: runner.HistoryWrites{Workspace: c.Workspace, Queue: runner.Redis{Client: client}},
		Generate: func(_ context.Context, job Finalization) (FinalizationResult, error) {
			generated++
			return FinalizationResult{Records: []sessions.Entry{{Kind: "post_chat_followup", Extra: map[string]json.RawMessage{"data": json.RawMessage(`{"assistant_entry_id":"r1-assistant","recaption":"done"}`)}}}}, nil
		},
		ApplyTx: func(context.Context, *sql.Tx, Finalization, FinalizationResult) error {
			applied++
			if applied == 1 {
				return errors.New("crash after append")
			}
			return nil
		}}
	if err := f.Drain(ctx); err == nil {
		t.Fatal("expected business failure")
	}
	if err := f.Drain(ctx); err != nil {
		t.Fatal(err)
	}
	if err := f.Drain(ctx); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(c.Workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	count := 0
	for _, e := range history.Entries {
		if e.Kind == "post_chat_followup" {
			count++
		}
	}
	if generated != 1 || applied != 2 || count != 1 {
		t.Fatalf("generated=%d applied=%d records=%d", generated, applied, count)
	}
}

func TestFinalizationConsumptionDoesNotReopenOldExternalResults(t *testing.T) {
	c, root := fixture(t)
	if err := os.MkdirAll(filepath.Join(root, "tool-results"), 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "tool-results", "old")
	if err := os.WriteFile(path, []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = w.Append(context.Background(), sessions.Entry{Kind: "message", ID: "old", Message: json.RawMessage(`{"role":"tool","content":"__FILE__:old"}`)}); err != nil {
		t.Fatal(err)
	}
	w.Close()
	if err = c.Consume(context.Background(), "s1"); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path, []byte{0xff}, 0600); err != nil {
		t.Fatal(err)
	}
	endedRun(t, c, "r1")
	if err = c.Consume(context.Background(), "s1"); err != nil {
		t.Fatal(err)
	}
	var jobs int
	if err = c.DB.QueryRow(`SELECT COUNT(*) FROM session_pending_finalization`).Scan(&jobs); err != nil || jobs != 1 {
		t.Fatalf("jobs=%d err=%v", jobs, err)
	}
}

func TestSQLiteSlowGenerationReleasesSingleConnection(t *testing.T) {
	// fixture uses the production SQLiteDSN and one pooled connection.
	c, _ := fixture(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	endedRun(t, c, "r1")
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	entered, release := make(chan struct{}), make(chan struct{})
	f := Finalizer{Consumer: c, Generate: func(ctx context.Context, _ Finalization) (FinalizationResult, error) {
		close(entered)
		select {
		case <-release:
			return FinalizationResult{}, nil
		case <-ctx.Done():
			return FinalizationResult{}, ctx.Err()
		}
	}, ApplyTx: func(context.Context, *sql.Tx, Finalization, FinalizationResult) error { return nil }}
	done := make(chan error, 1)
	go func() { done <- f.Process(ctx, "s1", "r1") }()
	select {
	case <-entered:
	case <-ctx.Done():
		t.Fatal("generator did not enter")
	}
	endedRun(t, c, "r2")
	err := c.Consume(ctx, "s1")
	close(release)
	if err != nil {
		t.Errorf("slow generation blocked event consumption on the shared connection: %v", err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestGenerationDoesNotOverwriteNewPhase(t *testing.T) {
	c, _ := fixture(t)
	ctx := context.Background()
	endedRun(t, c, "r1")
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	f := Finalizer{Consumer: c, Generate: func(ctx context.Context, job Finalization) (FinalizationResult, error) {
		// Another pure generator won, committed followup and advanced the task
		// while this model request was in flight.
		job.Task = "memory"
		payload, _ := json.Marshal(job)
		_, err := c.DB.ExecContext(ctx, `UPDATE session_pending_finalization SET payload=?,result=''`, string(payload))
		return FinalizationResult{Data: json.RawMessage(`{"stale":true}`)}, err
	}}
	if err := f.generateResult(ctx, "s1", "r1"); err != nil {
		t.Fatal(err)
	}
	var payload, result string
	if err := c.DB.QueryRow(`SELECT payload,result FROM session_pending_finalization`).Scan(&payload, &result); err != nil {
		t.Fatal(err)
	}
	var job Finalization
	_ = json.Unmarshal([]byte(payload), &job)
	if job.Task != "memory" || result != "" {
		t.Fatalf("stale generation overwrote next phase: task=%s result=%s", job.Task, result)
	}
}

func TestFinalizationKeepsRunEndTimeForMemoryIdleWindow(t *testing.T) {
	c, _ := fixture(t)
	ctx := context.Background()
	w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	spec := json.RawMessage(`{"mode":"executing","headless":false,"start_reason":"user","thinking_override":true,"tools":[{"name":"read"}]}`)
	start, _ := sessions.RunStartEntry("r1", spec)
	end, _ := sessions.RunEndEntry("r1", sessions.RunOutcome{Status: "completed"})
	finished, err := time.Parse(time.RFC3339Nano, end.Timestamp)
	if err != nil || finished.Location() != time.UTC {
		t.Fatalf("run_end finish time=%q err=%v", end.Timestamp, err)
	}
	for _, e := range []sessions.Entry{start,
		{Kind: "message", ID: "u1", LoopName: "root", Timestamp: "2026-09-30T14:00:00Z", Message: json.RawMessage(`{"role":"user","content":"analyse the full report"}`)},
		{Kind: "message", ID: "a1", ParentID: "u1", LoopName: "root", Message: json.RawMessage(`{"role":"assistant","content":"done"}`)}, end} {
		if _, err = w.Append(ctx, e); err != nil {
			t.Fatal(err)
		}
	}
	w.Close()
	if err = c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	var payload string
	if err = c.DB.QueryRow(`SELECT payload FROM session_pending_finalization`).Scan(&payload); err != nil {
		t.Fatal(err)
	}
	var job Finalization
	if err = json.Unmarshal([]byte(payload), &job); err != nil {
		t.Fatal(err)
	}
	if job.RunEnd.Timestamp != end.Timestamp {
		t.Fatal("persisted finish time changed in finalization payload")
	}
	if string(job.RunSpec) != string(spec) {
		t.Fatal("complete frozen runtime configuration changed")
	}
	history, err := sessions.ReadRootMetadataAt(c.Workspace, "s1")
	if err != nil || string(history.Entries[0].Extra["run_spec"]) != string(spec) {
		t.Fatalf("source history changed: %v", err)
	}
	found := false
	for _, e := range job.Entries {
		if e.ID == "u1" {
			found = e.Timestamp == "2026-09-30T14:00:00Z"
		}
	}
	if !found {
		t.Fatal("source user time lost from finalization payload")
	}
}

func TestFinalizationEntryCopyPreservesBranchControls(t *testing.T) {
	for _, reason := range []string{"user", "manual-compaction"} {
		t.Run(reason, func(t *testing.T) {
			spec, _ := json.Marshal(map[string]any{"headless": true, "start_reason": reason, "branch_tip": "tip", "model": "mock"})
			entry, _ := sessions.RunStartEntry("r1", spec)
			copied := finalizationEntries([]sessions.Entry{entry})[0]
			var control struct {
				Headless    bool   `json:"headless"`
				StartReason string `json:"start_reason"`
				BranchTip   string `json:"branch_tip"`
			}
			if err := json.Unmarshal(copied.Extra["run_spec"], &control); err != nil || !control.Headless || control.StartReason != reason || control.BranchTip != "tip" || sessions.BusinessRunStatus(copied) != sessions.BusinessRunStatus(entry) {
				t.Fatalf("control semantics changed: %+v %v", control, err)
			}
			copied.Extra["run_id"] = json.RawMessage(`"changed"`)
			if string(entry.Extra["run_id"]) != `"r1"` || string(entry.Extra["run_spec"]) != string(spec) {
				t.Fatal("queue copy mutated its source")
			}
		})
	}
}

func TestHeadlessCompletedRunNeverQueuesAutomaticFinalization(t *testing.T) {
	for _, headless := range []bool{false, true} {
		name := "interactive"
		if headless {
			name = "headless"
		}
		t.Run(name, func(t *testing.T) {
			c, _ := fixture(t)
			ctx := context.Background()
			w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
			if err != nil {
				t.Fatal(err)
			}
			spec, _ := json.Marshal(map[string]any{"mode": "executing", "runtime_type": "sandbox", "headless": headless})
			start, _ := sessions.RunStartEntry("r1", spec)
			assistant := sessions.Entry{Kind: "message", ID: "assistant", Message: json.RawMessage(`{"role":"assistant","content":"done"}`)}
			end, _ := sessions.RunEndEntry("r1", sessions.RunOutcome{Status: "completed"})
			for _, entry := range []sessions.Entry{start, assistant, end} {
				if _, err = w.Append(ctx, entry); err != nil {
					t.Fatal(err)
				}
			}
			w.Close()
			if err = c.Consume(ctx, "s1"); err != nil {
				t.Fatal(err)
			}
			var pending int
			if err = c.DB.QueryRow(`SELECT COUNT(*) FROM session_pending_finalization`).Scan(&pending); err != nil {
				t.Fatal(err)
			}
			want := 1
			if headless {
				want = 0
			}
			if pending != want {
				t.Fatalf("headless=%v pending=%d want=%d", headless, pending, want)
			}
		})
	}
}
