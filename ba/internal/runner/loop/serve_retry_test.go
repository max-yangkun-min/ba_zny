package loop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func waitServeRetry(t *testing.T, check func() bool, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for !check() {
		if time.Now().After(deadline) {
			t.Fatal("runner delivery did not settle before the test deadline")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func runServeRetry(t *testing.T, engine *Engine) (context.CancelFunc, <-chan error) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		defer close(done)
		done <- engine.Serve(ctx)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case err := <-done:
			if err != nil {
				t.Error(err)
			}
		case <-time.After(5 * time.Second):
			t.Error("Serve did not stop")
		}
	})
	return cancel, done
}

func TestServeRetriesCanceledPreparationForQueuedStoppedCohort(t *testing.T) {
	queue, workspace := newConcurrencyQueue(t)
	ctx := context.Background()
	for i := 0; i < 36; i++ {
		sid, rid := fmt.Sprintf("s%02d", i), fmt.Sprintf("r%02d", i)
		for _, tail := range []string{"workspace", ".blade/history"} {
			if err := os.MkdirAll(filepath.Join(workspace, sid, tail), 0700); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := queue.SubmitRun(ctx, runner.RunRequest{SessionID: sid, UserID: "alice", RunID: rid,
			Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"go"`)}}); err != nil {
			t.Fatal(err)
		}
		payload, _ := json.Marshal(map[string]string{"run_id": rid})
		if _, err := queue.SendCommand(ctx, sid, runner.Command{ID: "stop-" + rid, Kind: "StopRun", Payload: payload}); err != nil {
			t.Fatal(err)
		}
	}
	model := new(validationModel)
	var mu sync.Mutex
	attempts := map[string]int{}
	var canceled, retried atomic.Int32
	engine := &Engine{Redis: queue, Workspace: workspace, RunnerID: "retry-cohort", UserLimit: 4,
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)), Model: model,
		Server: sharedWorkspaceServer{fakeServer: fakeServer{spec: serverapi.RunSpec{
			Mode: "executing", MaxTurns: 1}}, cwd: filepath.Join(workspace, "shared")},
		NewTools: func(ctx context.Context, spec serverapi.RunSpec, _ serverapi.Credential, _ map[string]string) (Tool, error) {
			mu.Lock()
			attempts[spec.SessionID]++
			attempt, count := attempts[spec.SessionID], len(attempts)
			mu.Unlock()
			if attempt == 1 && count > 4 {
				if ctx.Err() != nil {
					t.Error("the run context should still be live")
				}
				canceled.Add(1)
				return nil, context.Canceled
			}
			if attempt > 1 {
				retried.Add(1)
			}
			return &fakeTool{}, nil
		}}
	runServeRetry(t, engine)
	waitServeRetry(t, func() bool { return canceled.Load() == 32 }, 30*time.Second)
	deadline := time.After(5 * time.Second)
	for retried.Load() == 0 {
		select {
		case <-deadline:
			t.Fatalf("live preparation was abandoned: canceled=%d queue=%d pending=%d user_leases=%d",
				canceled.Load(), queue.Client.XLen(ctx, "runs:pending").Val(),
				queue.Client.XPending(ctx, "runs:pending", "runners").Val().Count,
				queue.Client.ZCard(ctx, "user:{alice}:leases").Val())
		case <-time.After(10 * time.Millisecond):
		}
	}
	waitServeRetry(t, func() bool {
		return queue.Client.XLen(ctx, "runs:pending").Val() == 0 && queue.Client.ZCard(ctx, "user:{alice}:leases").Val() == 0
	}, 45*time.Second)
	for i := 0; i < 36; i++ {
		sid, rid := fmt.Sprintf("s%02d", i), fmt.Sprintf("r%02d", i)
		history, err := sessions.ReadRootHistoryAt(workspace, sid)
		if err != nil {
			t.Fatal(err)
		}
		starts, ends, stops := 0, 0, 0
		for _, row := range history.Entries {
			if string(row.Extra["run_id"]) != `"`+rid+`"` {
				continue
			}
			switch row.Kind {
			case "run_start":
				starts++
			case "run_command":
				if string(row.Extra["command_id"]) == `"stop-`+rid+`"` {
					stops++
				}
			case "run_end":
				ends++
				if string(row.Extra["status"]) != `"interrupted"` || string(row.Extra["finish_reason"]) != `"user_stop"` {
					t.Fatalf("wrong terminal outcome: %+v", row)
				}
			}
		}
		if starts != 1 || ends != 1 || stops != 1 || queue.Client.Exists(ctx, "sess:{"+sid+"}:lease").Val() != 0 || queue.Client.XLen(ctx, "sess:{"+sid+"}:cmd").Val() != 0 {
			t.Fatalf("incomplete run %s: starts=%d ends=%d stops=%d", rid, starts, ends, stops)
		}
	}
	if queue.Client.XPending(ctx, "runs:pending", "runners").Val().Count != 0 || model.calls.Load() != 0 || retried.Load() != 32 {
		t.Fatalf("cohort not settled: retries=%d model_calls=%d", retried.Load(), model.calls.Load())
	}
}

type serveRetryLog struct {
	slog.Handler
	failed chan struct{}
}

func (h serveRetryLog) Handle(ctx context.Context, record slog.Record) error {
	if record.Message == "failed to close invalid run" {
		select {
		case h.failed <- struct{}{}:
		default:
		}
	}
	return h.Handler.Handle(ctx, record)
}

func lockDuringRejectedPrepare(t *testing.T, engine *Engine, workspace string, status, queries *atomic.Int32) <-chan *sessions.Writer {
	t.Helper()
	locked := make(chan *sessions.Writer, 1)
	t.Cleanup(func() {
		select {
		case writer := <-locked:
			_ = writer.Close()
		default:
		}
	})
	validationHTTPFixture(t, engine, status, queries, func() string {
		writer, err := sessions.OpenWriter(workspace, "s1", nil)
		if err != nil {
			t.Error(err)
		} else {
			locked <- writer
		}
		return `{"detail":"unsupported input"}`
	})
	return locked
}

func TestServeRetriesRejectedRunWriteWithoutRepeatingPreparation(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	ctx := context.Background()
	var status, queries atomic.Int32
	status.Store(http.StatusBadRequest)
	locked := lockDuringRejectedPrepare(t, engine, workspace, &status, &queries)
	model := new(validationModel)
	engine.Model = model
	failed := make(chan struct{}, 1)
	engine.Logger = slog.New(serveRetryLog{Handler: slog.NewTextHandler(io.Discard, nil), failed: failed})
	request := runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "rejected-write", Kind: "start"}
	id, err := queue.SubmitRun(ctx, request)
	if err != nil {
		t.Fatal(err)
	}
	runServeRetry(t, engine)
	select {
	case <-failed:
	case <-time.After(5 * time.Second):
		t.Fatal("expected history-busy rejection write")
	}
	writer := <-locked
	defer writer.Close()
	status.Store(http.StatusOK)
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	waitServeRetry(t, func() bool { return queue.Client.XLen(ctx, "runs:pending").Val() == 0 }, 7*time.Second)
	if err := queue.FailClaim(ctx, workspace, runner.PendingRun{ID: id, Request: request}, "invalid_request"); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	starts, ends := 0, 0
	for _, row := range history.Entries {
		if string(row.Extra["run_id"]) != `"rejected-write"` {
			continue
		}
		if row.Kind == "run_start" {
			starts++
		}
		if row.Kind == "run_end" {
			ends++
			if string(row.Extra["status"]) != `"failed"` || string(row.Extra["finish_reason"]) != `"invalid_request"` {
				t.Fatalf("wrong rejected terminal: %+v", row)
			}
		}
	}
	if starts != 1 || ends != 1 || queries.Load() != 1 || model.calls.Load() != 0 || queue.Client.XPending(ctx, "runs:pending", "runners").Val().Count != 0 {
		t.Fatalf("rejection retried preparation or duplicated its result: starts=%d ends=%d queries=%d", starts, ends, queries.Load())
	}
}

func TestServeShutdownReturnsCanceledPreparationWithoutRetry(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var tools atomic.Int32
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		tools.Add(1)
		cancel()
		return nil, context.Canceled
	}
	if _, err := queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "shutdown-pending", Kind: "start"}); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- engine.Serve(ctx) }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Serve did not stop after its context was canceled")
	}
	check := context.Background()
	if tools.Load() != 1 || queue.Client.XLen(check, "runs:pending").Val() != 1 || queue.Client.XPending(check, "runs:pending", "runners").Val().Count != 0 || queue.Client.ZCard(check, "user:{alice}:leases").Val() != 0 {
		t.Fatalf("shutdown retried or lost pending preparation: tools=%d", tools.Load())
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range history.Entries {
		if row.Kind == "run_start" || row.Kind == "run_end" {
			t.Fatal("unadmitted shutdown wrote a terminal run")
		}
	}
}

func TestServeShutdownStopsRejectedWriteRetries(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	var status, queries atomic.Int32
	status.Store(http.StatusBadRequest)
	locked := lockDuringRejectedPrepare(t, engine, workspace, &status, &queries)
	failed := make(chan struct{}, 1)
	engine.Logger = slog.New(serveRetryLog{Handler: slog.NewTextHandler(io.Discard, nil), failed: failed})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if _, err := queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "shutdown-rejected", Kind: "start"}); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- engine.Serve(ctx) }()
	select {
	case <-failed:
	case <-time.After(5 * time.Second):
		t.Fatal("expected rejection-write contention")
	}
	writer := <-locked
	defer writer.Close()
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Serve retried rejected writes after shutdown")
	}
	check := context.Background()
	if queries.Load() != 1 || queue.Client.XLen(check, "runs:pending").Val() != 1 || queue.Client.XPending(check, "runs:pending", "runners").Val().Count != 0 {
		t.Fatal("shutdown lost the unresolved rejected delivery")
	}
	entries, err := writer.Entries()
	if err != nil || len(entries) != 1 || entries[0].ID != "user-1" {
		t.Fatalf("shutdown wrote rejected history while another writer owned it: %v %v", entries, err)
	}
}

func TestServeRetainsInvalidHistoryWithoutRepeatedWrites(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	var status, queries atomic.Int32
	status.Store(http.StatusBadRequest)
	validationHTTPFixture(t, engine, &status, &queries)
	failed := make(chan struct{}, 10)
	engine.Logger = slog.New(serveRetryLog{Handler: slog.NewTextHandler(io.Discard, nil), failed: failed})
	path := filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl")
	broken := []byte("{\"kind\":\"message\",\"log_seq\":1,\"id\":\"one\"}\n{\"kind\":\"message\",\"log_seq\":1,\"id\":\"two\"}\n")
	if err := os.WriteFile(path, broken, 0600); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if _, err := queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "history-needs-repair", Kind: "start"}); err != nil {
		t.Fatal(err)
	}
	runServeRetry(t, engine)
	select {
	case <-failed:
	case <-time.After(5 * time.Second):
		t.Fatal("expected invalid-history write failure")
	}
	select {
	case <-failed:
		t.Fatal("irrecoverable history was retried without repair")
	case <-time.After(3500 * time.Millisecond):
	}
	unchanged, err := os.ReadFile(path)
	if err != nil || string(unchanged) != string(broken) || queries.Load() != 1 || queue.Client.XLen(ctx, "runs:pending").Val() != 1 || queue.Client.XPending(ctx, "runs:pending", "runners").Val().Count != 1 {
		t.Fatal("unsettled invalid history was changed or its delivery lost")
	}
}

type waitingRunLog struct {
	slog.Handler
	records chan slog.Record
}

func (h waitingRunLog) Handle(ctx context.Context, record slog.Record) error {
	if record.Message == "run waiting" && record.Level == slog.LevelWarn {
		h.records <- record.Clone()
	}
	return h.Handler.Handle(ctx, record)
}

func nextWaitingLog(t *testing.T, records <-chan slog.Record, category string) map[string]slog.Value {
	t.Helper()
	select {
	case record := <-records:
		fields := map[string]slog.Value{}
		record.Attrs(func(attr slog.Attr) bool {
			fields[attr.Key] = attr.Value
			return true
		})
		if fields["error_category"].String() != category {
			t.Fatalf("want %s, got %v", category, fields)
		}
		return fields
	case <-time.After(5 * time.Second):
		t.Fatalf("no waiting log for %s", category)
		return nil
	}
}

func TestServeWaitsForWriterAndLiveLeaseBeforePreparing(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	ctx := context.Background()
	var status, queries atomic.Int32
	status.Store(http.StatusOK)
	validationHTTPFixture(t, engine, &status, &queries)
	model := new(validationModel)
	engine.Model = model
	logs := make(chan slog.Record, 16)
	engine.Logger = slog.New(waitingRunLog{slog.NewTextHandler(io.Discard, nil), logs})
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	lease := runner.Lease{Redis: queue, SessionID: "s1", RunnerID: "previous", UserID: "alice"}
	if err := queue.Heartbeat(ctx, lease.RunnerID); err != nil {
		t.Fatal(err)
	}
	if err := lease.Acquire(ctx, 2); err != nil {
		t.Fatal(err)
	}
	defer lease.Release(ctx)

	request := runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "queued-input", Kind: "start",
		Input: &runner.ChatInput{Message: json.RawMessage(`"pending user input"`)}}
	if _, err := queue.SubmitRun(ctx, request); err != nil {
		t.Fatal(err)
	}
	runServeRetry(t, engine)
	first := nextWaitingLog(t, logs, "history_busy")
	delay := first["retry_delay_ms"].Int64()
	if first["attempt"].Int64() != 1 || delay < 400 || delay > 600 {
		t.Fatalf("unexpected first retry: %v", first)
	}
	// The second probe happens with the writer still held and must be suppressed.
	// Attempt 2 waits 800-1200ms, so delay+400ms leaves >=400ms margin on both sides.
	time.Sleep(time.Duration(delay+400) * time.Millisecond)
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	afterWriter := nextWaitingLog(t, logs, "lease_held")
	if afterWriter["attempt"].Int64() != 3 || afterWriter["suppressed"].Int64() != 1 ||
		afterWriter["suppressed_category"].String() != "history_busy" || afterWriter["retry_delay_ms"].Int64() < 1600 {
		t.Fatalf("retry did not back off and summarize: %v", afterWriter)
	}
	if queries.Load() != 0 {
		t.Fatalf("prepare reached Python while writer/lease was busy: %d", queries.Load())
	}
	if err := lease.Release(ctx); err != nil {
		t.Fatal(err)
	}
	waitServeRetry(t, func() bool {
		return queue.Client.XLen(ctx, "runs:pending").Val() == 0 && queue.Client.Exists(ctx, "sess:{s1}:lease").Val() == 0
	}, 5*time.Second)
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	var starts, ends, inputs int
	for _, row := range history.Entries {
		if string(row.Extra["run_id"]) == `"queued-input"` {
			switch row.Kind {
			case "run_start":
				starts++
			case "run_end":
				ends++
			}
		}
		if row.Kind == "message" && strings.Contains(string(row.Message), "pending user input") {
			inputs++
		}
	}
	if starts != 1 || ends != 1 || inputs != 1 || queries.Load() != 1 || model.calls.Load() != 1 {
		t.Fatalf("queued run did not execute exactly once: starts=%d ends=%d inputs=%d prepares=%d model=%d",
			starts, ends, inputs, queries.Load(), model.calls.Load())
	}
}

func TestServeShutdownReturnsBusyPendingRun(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	ctx := context.Background()
	var status, queries atomic.Int32
	status.Store(http.StatusOK)
	validationHTTPFixture(t, engine, &status, &queries)
	logs := make(chan slog.Record, 4)
	engine.Logger = slog.New(waitingRunLog{slog.NewTextHandler(io.Discard, nil), logs})
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	request := runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "wait-shutdown", Kind: "start",
		Input: &runner.ChatInput{Message: json.RawMessage(`"keep this"`)}}
	if _, err := queue.SubmitRun(ctx, request); err != nil {
		t.Fatal(err)
	}
	cancel, done := runServeRetry(t, engine)
	nextWaitingLog(t, logs, "history_busy")
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Serve did not stop")
	}
	claimCtx, stopClaim := context.WithTimeout(ctx, 5*time.Second)
	defer stopClaim()
	claims, err := queue.ClaimNew(claimCtx, "next-runner", 1)
	if err != nil || len(claims) != 1 || claims[0].Request.RunID != request.RunID ||
		claims[0].Request.Input == nil || string(claims[0].Request.Input.Message) != string(request.Input.Message) || queries.Load() != 0 {
		t.Fatalf("waiting run was not returned intact: %v, %v, prepares=%d", claims, err, queries.Load())
	}
}

func TestServeRetriesOnlyCodedPrepareConflict(t *testing.T) {
	engine, queue, _, _ := childRunFixture(t, false)
	ctx := context.Background()
	var status, queries atomic.Int32
	status.Store(http.StatusConflict)
	var coded atomic.Bool
	coded.Store(true)
	validationHTTPFixture(t, engine, &status, &queries, func() string {
		if coded.Load() {
			return `{"detail":{"code":"history_changed_during_preparation","message":"private conflict detail"}}`
		}
		return `{"detail":"unrelated conflict"}`
	})
	engine.Model = new(validationModel)
	logs := make(chan slog.Record, 4)
	engine.Logger = slog.New(waitingRunLog{slog.NewTextHandler(io.Discard, nil), logs})
	request := runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "prepare-conflict", Kind: "start"}
	if _, err := queue.SubmitRun(ctx, request); err != nil {
		t.Fatal(err)
	}
	runServeRetry(t, engine)
	fields := nextWaitingLog(t, logs, "history_changed")
	if fields["http_status"].Int64() != http.StatusConflict || fields["internal_route"].String() != "/internal/runner/prepare" {
		t.Fatalf("missing safe conflict diagnostics: %v", fields)
	}
	status.Store(http.StatusOK)
	waitServeRetry(t, func() bool {
		return queue.Client.XLen(ctx, "runs:pending").Val() == 0 && queue.Client.Exists(ctx, "sess:{s1}:lease").Val() == 0
	}, 5*time.Second)
	if queries.Load() != 2 || engine.Model.(*validationModel).calls.Load() != 1 {
		t.Fatalf("coded conflict did not recover: queries=%d", queries.Load())
	}
	coded.Store(false)
	status.Store(http.StatusConflict)
	request.RunID = "plain-conflict"
	var permanent *PermanentError
	if err := engine.Run(ctx, runner.PendingRun{Request: request}); !errors.As(err, &permanent) {
		t.Fatalf("plain HTTP 409 should be permanent, got %T", err)
	}
}

func TestRetryDelayBackoffCapAndJitter(t *testing.T) {
	if got := retryDelay(1, 0.5); got != 500*time.Millisecond {
		t.Fatalf("attempt 1 midpoint = %v, want 500ms", got)
	}
	if got := retryDelay(1, 0.0); got != 400*time.Millisecond {
		t.Fatalf("attempt 1 min jitter = %v, want 400ms", got)
	}
	if got := retryDelay(1, 1.0); got != 600*time.Millisecond {
		t.Fatalf("attempt 1 max jitter = %v, want 600ms", got)
	}
	if got := retryDelay(6, 0.5); got != 16*time.Second {
		t.Fatalf("attempt 6 cap = %v, want 16s", got)
	}
	if got := retryDelay(20, 0.5); got != 16*time.Second {
		t.Fatalf("attempt 20 cap = %v, want 16s", got)
	}
}
