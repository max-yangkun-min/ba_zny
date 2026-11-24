package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestGoMaintenanceActivationOutlivesCallerAndClosesAllUnits(t *testing.T) {
	for _, beforeStart := range []bool{false, true} {
		name := "after-start"
		if beforeStart {
			name = "before-start"
		}
		t.Run(name, func(t *testing.T) {
			started := make(chan string, 4)
			work := func(name string) func(context.Context) error {
				return func(ctx context.Context) error { started <- name; <-ctx.Done(); return ctx.Err() }
			}
			d := &RunnerMaintenanceDriver{activated: make(chan struct{}), ready: func() bool { return true }, consume: work("consume"), tick: work("tick"), finalize: work("finalize"), recoverAnswers: work("answers")}
			if beforeStart {
				d.Activate()
			}
			d.Start(context.Background())
			d.Activate()
			d.Activate()
			seen := map[string]bool{}
			deadline := time.NewTimer(6 * time.Second)
			defer deadline.Stop()
			for len(seen) < 4 {
				select {
				case unit := <-started:
					if seen[unit] {
						t.Fatalf("duplicate unit %s", unit)
					}
					seen[unit] = true
				case <-deadline.C:
					t.Fatal("maintenance did not start")
				}
			}
			closed := make(chan struct{})
			go func() { d.Close(); close(closed) }()
			select {
			case <-closed:
			case <-deadline.C:
				t.Fatal("Go shutdown did not cancel maintenance")
			}
		})
	}
}
func TestGoMaintenanceCanCloseBeforePythonActivation(t *testing.T) {
	d := &RunnerMaintenanceDriver{activated: make(chan struct{}), ready: func() bool { t.Error("maintenance ran before activation"); return false }}
	d.Start(context.Background())
	d.Close()
}

func TestConsumerContinuesAfterActivationHTTPReturns(t *testing.T) {
	c, writes := finalizationFixture(t)
	c.DB.SetMaxOpenConns(1)
	ctx := context.Background()
	writer, err := writes.Open(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	start, err := sessions.RunStartEntry("r1", json.RawMessage(`{"mode":"executing"}`))
	if err != nil {
		t.Fatal(err)
	}
	start, err = writer.Append(ctx, start)
	writer.Close()
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	driver := RegisterRunnerMaintenanceHandlers(mux, c, writes, &consumer.Finalizer{Consumer: c})
	driver.tick = func(context.Context) error { return nil }
	driver.Start(ctx)
	defer driver.Close()
	caller, cancel := context.WithCancel(ctx)
	response := httptest.NewRecorder()
	mux.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/internal/runner/maintenance/activate", nil).WithContext(caller))
	cancel()
	if response.Code != http.StatusOK {
		t.Fatalf("activation: %s", response.Body.String())
	}
	timeout := time.NewTimer(6 * time.Second)
	defer timeout.Stop()
	poll := time.NewTicker(10 * time.Millisecond)
	defer poll.Stop()
	for {
		var progress uint64
		err = c.DB.QueryRow(`SELECT log_seq FROM session_event_progress WHERE session_id='s1'`).Scan(&progress)
		if err == nil && progress >= start.LogSeq {
			return
		}
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			t.Fatal(err)
		}
		select {
		case <-timeout.C:
			t.Fatal("consumer stopped with the activation HTTP request")
		case <-poll.C:
		}
	}
}

// Opt-in wall-clock fault probe: normal regression tests use an injected clock.
func TestFinalizationMaintenanceFaultProbe(t *testing.T) {
	if os.Getenv("BLADE_FINALIZATION_FAULT_PROBE") != "1" {
		t.Skip("opt-in 62 second maintenance probe")
	}
	c, writes := finalizationFixture(t)
	for _, id := range []string{"bad", "healthy"} {
		payload, _ := json.Marshal(consumer.Finalization{SessionID: "s1", RunID: id, Task: "memory"})
		if _, err := c.DB.Exec(`INSERT INTO session_pending_finalization(session_id,run_id,payload) VALUES('s1',?,?)`, id, string(payload)); err != nil {
			t.Fatal(err)
		}
	}
	var bad, healthy atomic.Int32
	f := &consumer.Finalizer{Consumer: c, Writes: writes, Generate: func(_ context.Context, job consumer.Finalization) (consumer.FinalizationResult, error) {
		if job.RunID == "bad" {
			bad.Add(1)
			return consumer.FinalizationResult{}, &consumer.FinalizationFailure{Category: "model_not_found"}
		}
		healthy.Add(1)
		return consumer.FinalizationResult{}, nil
	}, ApplyTx: func(context.Context, *sql.Tx, consumer.Finalization, consumer.FinalizationResult) error { return nil }}
	for range 2 { // restart the maintenance driver and Finalizer halfway through
		driver := &RunnerMaintenanceDriver{activated: make(chan struct{}), ready: func() bool { return true }, consume: func(ctx context.Context) error { <-ctx.Done(); return ctx.Err() }, tick: func(context.Context) error { return nil }, finalize: f.Drain}
		driver.Start(context.Background())
		driver.Activate()
		<-time.After(31 * time.Second)
		driver.Close()
		f = &consumer.Finalizer{Consumer: c, Writes: writes, Generate: f.Generate, ApplyTx: f.ApplyTx}
	}
	var attempts int
	var next int64
	var category string
	if err := c.DB.QueryRow(`SELECT attempts,next_attempt_at,error_category FROM session_finalization_retry WHERE run_id='bad'`).Scan(&attempts, &next, &category); err != nil {
		t.Fatal(err)
	}
	t.Logf("62s real maintenance incl restart: bad_calls=%d healthy_calls=%d attempts=%d category=%s next_attempt_at=%d", bad.Load(), healthy.Load(), attempts, category, next)
	if bad.Load() != 1 || healthy.Load() != 1 || attempts != 1 || next <= time.Now().UnixMilli() {
		t.Fatal("maintenance bypassed backoff or blocked healthy task")
	}
}

func TestHistoryWriteRefreshesReconcileCandidate(t *testing.T) {
	for _, pg := range []bool{false, true} {
		name := "sqlite"
		if pg {
			name = "postgres"
		}
		t.Run(name, func(t *testing.T) {
			c, writes := finalizationFixtureDB(t, pg)
			ctx := context.Background()
			if _, err := c.DB.Exec(`UPDATE sessions SET status='completed',updated_at='2000-01-01T00:00:00+00:00' WHERE id='s1'`); err != nil {
				t.Fatal(err)
			}
			if _, err := c.DB.Exec(`INSERT INTO sessions (id,status,updated_at) VALUES ('../silent','completed','2000-01-01T00:00:00Z')`); err != nil {
				t.Fatal(err)
			}
			if err := c.Reconcile(ctx); err != nil {
				t.Fatalf("initial reconcile selected a quiet terminal session: %v", err)
			}
			mux := http.NewServeMux()
			RegisterRunnerHistoryHandlers(mux, writes, c, nil)
			response := httptest.NewRecorder()
			body := strings.NewReader(`{"session_id":"s1","command_id":"move","kind":"AppendRecord","write":{"record":{"kind":"workspace_change","id":"move","data":{"to":"/new"}}}}`)
			mux.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/internal/runner/history/write", body))
			if response.Code != http.StatusOK {
				t.Fatalf("history write: %s", response.Body.String())
			}
			if err := c.Reconcile(ctx); err != nil {
				t.Fatalf("steady reconcile selected a quiet terminal session: %v", err)
			}
			if seq, err := c.ReadProgress(ctx, "s1"); err != nil || seq == 0 {
				t.Fatalf("reconcile missed the updated terminal session: seq=%d err=%v", seq, err)
			}
		})
	}
}

func TestDelayedClaimRefreshesReconcileCandidate(t *testing.T) {
	for _, db := range []string{"sqlite", "postgres"} {
		for _, reject := range []bool{false, true} {
			name := "start"
			if reject {
				name = "reject"
			}
			t.Run(db+"/"+name, func(t *testing.T) {
				testDelayedClaimReconcile(t, db == "postgres", reject)
			})
		}
	}
}

func testDelayedClaimReconcile(t *testing.T, pg, reject bool) {
	ctx := context.Background()
	c, writes := finalizationFixtureDB(t, pg)
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	appendFinalizationRun(t, c, "old-run", true)
	check(c.Consume(ctx, "s1"))
	oldSeq, err := c.ReadProgress(ctx, "s1")
	check(err)

	// Age the submission timestamp and advance the real reconcile watermark.
	submitted := time.Now().UTC().Add(-3 * time.Minute)
	_, err = c.DB.Exec("UPDATE sessions SET updated_at="+sqlBind(pg, 1)+" WHERE id='s1'", submitted.Format(time.RFC3339Nano))
	check(err)
	_, err = c.DB.Exec(`INSERT INTO sessions (id,status,updated_at) VALUES ('../silent','completed','2000-01-01T00:00:00Z')`)
	check(err)
	queue := writes.Queue
	check(queue.Init(ctx))
	const rid = "delayed-run"
	_, err = queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "u", RunID: rid, Kind: "start"})
	check(err)
	check(c.Reconcile(ctx))
	var scannedAt string
	check(c.DB.QueryRow(`SELECT scanned_at FROM session_event_scan WHERE id=1`).Scan(&scannedAt))
	scanned, err := time.Parse(time.RFC3339Nano, scannedAt)
	check(err)
	if !scanned.Add(-time.Minute).After(submitted) {
		t.Fatalf("submission still inside lookback: %s", scannedAt)
	}

	var projected []sessions.Entry
	c.AfterConsume = func(_ context.Context, _ string, entries []sessions.Entry) error {
		projected = append(projected, entries...)
		return nil
	}
	mux := http.NewServeMux()
	RegisterRunnerMaintenanceHandlers(mux, c, writes, &consumer.Finalizer{Consumer: c})
	var unavailable atomic.Bool
	unavailable.Store(reject)
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if unavailable.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		mux.ServeHTTP(w, r)
	}))
	defer gateway.Close()
	api, err := serverapi.NewGateway(gateway.URL, make([]byte, 32))
	check(err)
	queue.TouchSession = api.TouchSession

	claims, err := queue.ClaimNew(ctx, "runner", 1)
	check(err)
	if len(claims) != 1 {
		t.Fatalf("expected one delivery, got %d", len(claims))
	}
	if reject {
		err := queue.FailClaim(ctx, c.Workspace, claims[0], "prepare_failed")
		var statusErr *serverapi.StatusError
		if !errors.Is(err, runner.ErrAdmissionAck) || !errors.As(err, &statusErr) || statusErr.Code != http.StatusServiceUnavailable {
			t.Fatalf("expected retryable refresh failure, got %v", err)
		}
		unavailable.Store(false)
		reclaimed, err := queue.ClaimStale(ctx, "replacement", 0, 1)
		check(err)
		if len(reclaimed) != 1 || reclaimed[0].ID != claims[0].ID {
			t.Fatalf("failed refresh lost the pending delivery: %v", reclaimed)
		}
		_, done, err := queue.BeginPreparation(ctx, c.Workspace, reclaimed[0])
		check(err)
		if !done {
			t.Fatal("reclaimed rejection should already be durable")
		}
	} else {
		handle, err := queue.StartClaim(ctx, c.Workspace, "runner", 1, claims[0], json.RawMessage(`{"mode":"executing"}`))
		check(err)
		if handle == nil {
			t.Fatal("delivery was not admitted")
		}
		_, err = handle.Append(ctx, sessions.Entry{Kind: "message", ID: "delayed-message", Message: json.RawMessage(`{"role":"assistant","content":"failed"}`)})
		if err != nil {
			_ = handle.Close(ctx)
			t.Fatal(err)
		}
		check(handle.EndWithOutcome(ctx, sessions.RunOutcome{Status: "failed"}))
	}

	root, err := runner.HistoryRoot(c.Workspace, "s1")
	check(err)
	check(os.Chtimes(filepath.Join(root, "session.jsonl"), submitted, submitted))
	var status, updatedAt string
	check(c.DB.QueryRow(`SELECT status,updated_at FROM sessions WHERE id='s1'`).Scan(&status, &updatedAt))
	updated, err := time.Parse(time.RFC3339Nano, updatedAt)
	check(err)
	progress, err := c.ReadProgress(ctx, "s1")
	check(err)
	terminal, err := consumer.ReadRunTerminal(ctx, c.DB, pg, "s1", rid)
	check(err)
	if status != "completed" || updated.Before(scanned) || progress != oldSeq || terminal != nil || len(projected) != 0 {
		t.Fatalf("expected refresh without consumption: %s %s progress=%d terminal=%+v projected=%d", status, updatedAt, progress, terminal, len(projected))
	}

	history, err := sessions.ReadRootMetadataAt(c.Workspace, "s1")
	check(err)
	high := history.Entries[len(history.Entries)-1].LogSeq
	want := []string{"run_start", "message", "run_end"}
	if reject {
		want = []string{"run_start", "run_end"}
	}
	check(c.Reconcile(ctx))
	check(c.Reconcile(ctx))
	var kinds []string
	for _, entry := range projected {
		kinds = append(kinds, entry.Kind)
		if (entry.Kind == "run_start" || entry.Kind == "run_end") && string(entry.Extra["run_id"]) != `"delayed-run"` {
			t.Fatalf("unexpected projected run: %+v", entry)
		}
	}
	progress, err = c.ReadProgress(ctx, "s1")
	check(err)
	terminal, err = consumer.ReadRunTerminal(ctx, c.DB, pg, "s1", rid)
	check(err)
	check(c.DB.QueryRow(`SELECT status FROM sessions WHERE id='s1'`).Scan(&status))
	if strings.Join(kinds, ",") != strings.Join(want, ",") || status != "failed" ||
		terminal == nil || terminal.Status != "failed" || terminal.LogSeq != high || progress != high {
		t.Fatalf("projection differs from durable history: kinds=%v status=%s terminal=%+v progress=%d high=%d", kinds, status, terminal, progress, high)
	}
}
