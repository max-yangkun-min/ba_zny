package loop

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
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
	go func() { done <- engine.Serve(ctx) }()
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
			Mode: "executing", RuntimeType: "sandbox", MaxTurns: 1}}, cwd: filepath.Join(workspace, "shared")},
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

func TestServeRetriesRejectedRunWriteWithoutRepeatingPreparation(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	ctx := context.Background()
	var status, queries atomic.Int32
	status.Store(http.StatusBadRequest)
	validationHTTPFixture(t, engine, &status, &queries)
	model := new(validationModel)
	engine.Model = model
	failed := make(chan struct{}, 1)
	engine.Logger = slog.New(serveRetryLog{Handler: slog.NewTextHandler(io.Discard, nil), failed: failed})
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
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
	// The endpoint now accepts requests. The existing rejected request must
	// still finalize once; retrying preparation would execute it unexpectedly.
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
	validationHTTPFixture(t, engine, &status, &queries)
	failed := make(chan struct{}, 1)
	engine.Logger = slog.New(serveRetryLog{Handler: slog.NewTextHandler(io.Discard, nil), failed: failed})
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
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
