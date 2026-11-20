package consumer

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"sync"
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
	start, _ := sessions.RunStartEntry(runID, json.RawMessage(`{"mode":"executing"}`))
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
	if job.Version != 2 || len(job.Entries) != 0 || len(job.RunSpec) != 0 || len(payload) > 200 {
		t.Fatalf("expected compact finalization pointer: %s", payload)
	}
	finalizer := Finalizer{Consumer: c}
	if found, err := finalizer.loadFinalization(&job); err != nil || !found {
		t.Fatalf("frozen source found=%t err=%v", found, err)
	}
	if job.RunID != "r1" || job.Task != "" || job.BranchTip != "r1-assistant" || string(job.RunEnd.Extra["plan_statuses"]) != `{"1":"done"}` {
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
		job.Task = "memory"
		payload, _ := json.Marshal(job)
		_, err := c.DB.ExecContext(ctx, `UPDATE session_pending_finalization SET payload=?,result=''`, string(payload))
		return FinalizationResult{Data: json.RawMessage(`{"stale":true}`)}, err
	}}
	var source string
	if err := c.DB.QueryRow(`SELECT payload FROM session_pending_finalization`).Scan(&source); err != nil {
		t.Fatal(err)
	}
	var frozen Finalization
	if err := json.Unmarshal([]byte(source), &frozen); err != nil {
		t.Fatal(err)
	}
	if err := f.generateResult(ctx, frozen, source, false); err != nil {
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
	if job.LastUserTS != end.Timestamp {
		t.Fatal("persisted finish time changed in finalization payload")
	}
	finalizer := Finalizer{Consumer: c}
	if found, err := finalizer.loadFinalization(&job); err != nil || !found {
		t.Fatalf("frozen source found=%t err=%v", found, err)
	}
	var frozen map[string]any
	json.Unmarshal(job.RunSpec, &frozen)
	if frozen["thinking_override"] != true || frozen["mode"] != "executing" {
		t.Fatal("finalization lost frozen request settings")
	}
	if _, exists := frozen["tools"]; exists {
		t.Fatal("finalization unnecessarily hydrated frozen tool definitions")
	}
	history, err := sessions.ReadRootMetadataAt(c.Workspace, "s1")
	if err != nil {
		t.Fatalf("source history changed: %v", err)
	}
	restored, err := sessions.ResolveRunSpec(c.Workspace, "s1", history.Entries[0])
	var want, got map[string]any
	json.Unmarshal(spec, &want)
	json.Unmarshal(restored, &got)
	if err != nil || !reflect.DeepEqual(want, got) {
		t.Fatalf("source frozen snapshot changed: %s %v", restored, err)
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
			spec, _ := json.Marshal(map[string]any{"mode": "executing", "headless": headless})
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

func TestFinalizerGivesOtherSessionsATurnBeforeLongBacklog(t *testing.T) {
	c, _ := fixture(t)
	if _, err := c.DB.Exec(`INSERT INTO sessions VALUES('s2','bob','completed','','/workspace')`); err != nil {
		t.Fatal(err)
	}
	for _, sid := range []string{"s1", "s2"} {
		if err := os.MkdirAll(filepath.Join(c.Workspace, sid, "workspace"), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(c.Workspace, sid, ".blade", "history"), 0700); err != nil {
			t.Fatal(err)
		}
		for _, rid := range []string{"r1", "r2"} {
			payload, _ := json.Marshal(Finalization{SessionID: sid, RunID: rid})
			if _, err := c.DB.Exec(`INSERT INTO session_pending_finalization(session_id,run_id,payload,result) VALUES(?,?,?,'')`, sid, rid, string(payload)); err != nil {
				t.Fatal(err)
			}
		}
	}
	otherDone := make(chan struct{})
	f := Finalizer{Consumer: c, Generate: func(ctx context.Context, job Finalization) (FinalizationResult, error) {
		if deadline, ok := ctx.Deadline(); !ok || time.Until(deadline) > 2*time.Minute {
			t.Error("sweep has no bounded deadline")
		}
		if job.SessionID == "s1" && job.RunID == "r1" {
			select {
			case <-otherDone:
			case <-ctx.Done():
				return FinalizationResult{}, ctx.Err()
			}
		}
		return FinalizationResult{}, nil
	}, ApplyTx: func(_ context.Context, _ *sql.Tx, job Finalization, _ FinalizationResult) error {
		if job.SessionID == "s2" && job.RunID == "r1" {
			close(otherDone)
		}
		if job.RunID == "r2" {
			select {
			case <-otherDone:
			default:
				t.Error("second job ran before the other session's first job")
			}
		}
		return nil
	}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	watchdog := time.AfterFunc(3*time.Second, cancel)
	defer watchdog.Stop()
	if err := f.Drain(ctx); err != nil {
		t.Fatal(err)
	}
	var pending int
	if err := c.DB.QueryRow(`SELECT COUNT(*) FROM session_pending_finalization`).Scan(&pending); err != nil || pending != 0 {
		t.Fatalf("pending=%d err=%v", pending, err)
	}
}

func TestFinalizerCancellationRetainsUnfinishedJob(t *testing.T) {
	c, _ := fixture(t)
	payload, _ := json.Marshal(Finalization{SessionID: "s1", RunID: "r1"})
	if _, err := c.DB.Exec(`INSERT INTO session_pending_finalization(session_id,run_id,payload,result) VALUES('s1','r1',?,'')`, string(payload)); err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	f := Finalizer{Consumer: c, Generate: func(ctx context.Context, _ Finalization) (FinalizationResult, error) {
		close(started)
		<-ctx.Done()
		return FinalizationResult{}, ctx.Err()
	}, ApplyTx: func(context.Context, *sql.Tx, Finalization, FinalizationResult) error {
		t.Error("cancelled generation applied")
		return nil
	}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- f.Drain(ctx) }()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("generation did not start")
	}
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("error=%v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("cancelled sweep did not stop")
	}
	var pending int
	if err := c.DB.QueryRow(`SELECT COUNT(*) FROM session_pending_finalization WHERE result=''`).Scan(&pending); err != nil || pending != 1 {
		t.Fatalf("pending=%d err=%v", pending, err)
	}
}

func TestFinalizerRotatesPastCancelledSessionsOnNextSweep(t *testing.T) {
	c, _ := fixture(t)
	for _, sid := range []string{"s1", "s2", "s3", "s4", "s5"} {
		if _, err := c.DB.Exec(`INSERT OR IGNORE INTO sessions VALUES(?,?,'completed','','/workspace')`, sid, sid); err != nil {
			t.Fatal(err)
		}
		for _, dir := range []string{"workspace", filepath.Join(".blade", "history")} {
			if err := os.MkdirAll(filepath.Join(c.Workspace, sid, dir), 0700); err != nil {
				t.Fatal(err)
			}
		}
		payload, _ := json.Marshal(Finalization{SessionID: sid, RunID: "r1"})
		if _, err := c.DB.Exec(`INSERT INTO session_pending_finalization(session_id,run_id,payload,result) VALUES(?,'r1',?,'')`, sid, string(payload)); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	watchdog := time.AfterFunc(3*time.Second, cancel)
	defer watchdog.Stop()
	var mu sync.Mutex
	firstPass, started := true, 0
	fifthDone := make(chan struct{})
	f := Finalizer{Consumer: c, Generate: func(ctx context.Context, job Finalization) (FinalizationResult, error) {
		mu.Lock()
		started++
		n := started
		mu.Unlock()
		if firstPass {
			if n == 4 {
				cancel()
			}
			<-ctx.Done()
			return FinalizationResult{}, ctx.Err()
		}
		if job.SessionID == "s5" {
			close(fifthDone)
		} else {
			select {
			case <-fifthDone:
			case <-ctx.Done():
				return FinalizationResult{}, ctx.Err()
			}
		}
		return FinalizationResult{}, nil
	}, ApplyTx: func(context.Context, *sql.Tx, Finalization, FinalizationResult) error { return nil }}
	if err := f.Drain(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("first sweep: %v", err)
	}
	if started != 4 {
		t.Fatalf("started=%d", started)
	}
	firstPass = false
	started = 0
	// Cancelled generation attempts also retain backoff across sweeps.
	now := time.Now().Add(time.Minute)
	f.Now = func() time.Time { return now }
	retry, stop := context.WithTimeout(context.Background(), 3*time.Second)
	defer stop()
	if err := f.Drain(retry); err != nil {
		t.Fatal(err)
	}
	if started != 5 {
		t.Fatalf("remaining jobs=%d", started)
	}
}

func TestFinalizerConcurrentSweepDoesNotRegeneratePendingJob(t *testing.T) {
	c, _ := fixture(t)
	payload, _ := json.Marshal(Finalization{SessionID: "s1", RunID: "r1"})
	if _, err := c.DB.Exec(`INSERT INTO session_pending_finalization(session_id,run_id,payload,result) VALUES('s1','r1',?,'')`, string(payload)); err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{}, 2)
	f := Finalizer{Consumer: c, Generate: func(ctx context.Context, _ Finalization) (FinalizationResult, error) {
		started <- struct{}{}
		<-ctx.Done()
		return FinalizationResult{}, ctx.Err()
	}, ApplyTx: func(context.Context, *sql.Tx, Finalization, FinalizationResult) error { return nil }}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- f.Drain(ctx) }()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("sweep did not start")
	}
	if err := f.Drain(context.Background()); err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
		t.Fatal("overlapping sweep regenerated pending job")
	default:
	}
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("error=%v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("sweep did not cancel")
	}
}

func TestFinalizerKeepsMemoryDecisionAndApplicationInOneSerialInterval(t *testing.T) {
	for _, task := range []string{"", "memory"} {
		t.Run("task="+task, func(t *testing.T) {
			c, _ := fixture(t)
			payload, _ := json.Marshal(Finalization{SessionID: "s1", RunID: "r1", Task: task})
			if _, err := c.DB.Exec(`INSERT INTO session_pending_finalization(session_id,run_id,payload,result) VALUES('s1','r1',?,'')`, string(payload)); err != nil {
				t.Fatal(err)
			}
			f := Finalizer{Consumer: c}
			lock := f.memoryLock("alice")
			checkInterval := func(phase string) {
				available := lock.TryLock()
				if available {
					lock.Unlock()
				}
				if available != (task != "memory") {
					t.Errorf("%s: memory decision interval available=%v", phase, available)
				}
			}
			f.Generate = func(context.Context, Finalization) (FinalizationResult, error) {
				checkInterval("read and decide")
				return FinalizationResult{}, nil
			}
			f.ApplyTx = func(context.Context, *sql.Tx, Finalization, FinalizationResult) error {
				checkInterval("apply")
				return nil
			}
			if err := f.Process(context.Background(), "s1", "r1"); err != nil {
				t.Fatal(err)
			}
			if !lock.TryLock() {
				t.Fatal("completed job retained memory decision lock")
			}
			lock.Unlock()
		})
	}
}

func TestFinalizerPreparesWithoutHoldingSQLiteConnection(t *testing.T) {
	for _, changed := range []bool{false, true} {
		name := "unchanged"
		if changed {
			name = "advanced-by-another-process"
		}
		t.Run(name, func(t *testing.T) {
			c, _ := fixture(t)
			c.DB.SetMaxOpenConns(1)
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			endedRun(t, c, "r1")
			if err := c.Consume(ctx, "s1"); err != nil {
				t.Fatal(err)
			}
			query := func(ctx context.Context) error {
				var n int
				return c.DB.QueryRowContext(ctx, `SELECT 1`).Scan(&n)
			}
			applied := 0
			f := Finalizer{Consumer: c,
				Generate: func(context.Context, Finalization) (FinalizationResult, error) {
					return FinalizationResult{}, nil
				},
				Filter: func(ctx context.Context, _ Finalization, out FinalizationResult) (FinalizationResult, error) {
					return out, query(ctx)
				},
				PrepareApply: func(ctx context.Context, _ Finalization, out FinalizationResult) (FinalizationResult, error) {
					if err := query(ctx); err != nil {
						return out, err
					}
					if changed {
						if _, err := c.DB.ExecContext(ctx, `UPDATE session_pending_finalization SET result='{"data":{"new":true}}' WHERE session_id='s1'`); err != nil {
							return out, err
						}
					}
					out.ApplyState = "prepared"
					return out, nil
				},
				ApplyTx: func(ctx context.Context, tx *sql.Tx, _ Finalization, out FinalizationResult) error {
					applied++
					if out.ApplyState != "prepared" {
						t.Fatal("missing prepared state")
					}
					var n int
					return tx.QueryRowContext(ctx, `SELECT 1`).Scan(&n)
				},
			}
			if err := f.Process(ctx, "s1", "r1"); err != nil {
				t.Fatal(err)
			}
			want := 1
			if changed {
				want = 0
			}
			if applied != want {
				t.Fatalf("applied=%d want=%d", applied, want)
			}
		})
	}
}
