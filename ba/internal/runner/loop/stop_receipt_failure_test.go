package loop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

// The server gate stays blocked while the test first observes WatchStop running,
// then observes it finish after receiving a real StopRun. This establishes that
// its cancellation callback completed before the server returns its error,
// without adding a product testing hook or assuming a fixed scheduling delay.
// These tests must remain sequential because the watcher snapshot is global.
func stopReceiptWatcherPresent() bool {
	buf := make([]byte, 1<<20)
	n := runtime.Stack(buf, true)
	if n == len(buf) {
		panic("stop receipt goroutine snapshot truncated")
	}
	return strings.Contains(string(buf[:n]), "github.com/blade-hq/blade-agent/ba/internal/runner.(*RunHandle).WatchStop(")
}

func waitStopReceipt(t *testing.T, what string, check func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !check() {
		if time.Now().After(deadline) {
			t.Fatal("timeout: " + what)
		}
		time.Sleep(time.Millisecond)
	}
}

type stopReceiptFailureServer struct {
	Server
	target  string
	err     error
	entered chan struct{}
	release chan struct{}
	first   sync.Once
	calls   atomic.Int32
}

func (s *stopReceiptFailureServer) fail() error {
	s.calls.Add(1)
	s.first.Do(func() { close(s.entered) })
	<-s.release
	return s.err
}

func (s *stopReceiptFailureServer) LoadContextAtoms(ctx context.Context, lookup serverapi.Lookup) ([]serverapi.Atom, error) {
	if s.target == "context" {
		return nil, s.fail()
	}
	return s.Server.LoadContextAtoms(ctx, lookup)
}

func (s *stopReceiptFailureServer) GetHookConfigs(ctx context.Context, lookup serverapi.Lookup) ([]json.RawMessage, error) {
	if s.target == "hooks" {
		return nil, s.fail()
	}
	return s.Server.GetHookConfigs(ctx, lookup)
}

func TestStopRunReceiptSurvivesPostWatchFailure(t *testing.T) {
	for _, test := range []struct {
		name   string
		target string
		http   bool
		stop   bool
	}{
		{name: "context_http500", target: "context", http: true, stop: true},
		{name: "context_generic", target: "context", stop: true},
		{name: "hooks_http500", target: "hooks", http: true, stop: true},
		{name: "no_stop_generic", target: "context"},
	} {
		t.Run(test.name, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			model := new(validationModel)
			engine.Model = model
			injected := error(errors.New("injected post-watch failure"))
			route := "/internal/runner/context-atoms"
			if test.target == "hooks" {
				route = "/internal/runner/hook-configs"
			}
			if test.http {
				injected = &serverapi.StatusError{Path: route, Code: 500, Body: "injected test failure"}
			}
			service := &stopReceiptFailureServer{Server: engine.Server, target: test.target, err: injected,
				entered: make(chan struct{}), release: make(chan struct{})}
			engine.Server = service
			var release sync.Once
			releaseServer := func() { release.Do(func() { close(service.release) }) }
			defer releaseServer()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "stop-receipt-r1", Kind: "start"})
			done := make(chan error, 1)
			go func() { done <- engine.Run(ctx, claim) }()
			select {
			case <-service.entered:
			case <-time.After(5 * time.Second):
				t.Fatal("failing server method not entered")
			}
			waitStopReceipt(t, "WatchStop started", stopReceiptWatcherPresent)
			retainedCommands := map[string]runner.Command{}
			if test.stop {
				// A fatal-error finalizer must not apply this queued supplement
				// or acknowledge another run's StopRun while settling our stop.
				for _, command := range []runner.Command{
					{ID: "keep-supplement", Kind: "AppendInput", Payload: json.RawMessage(`{"run_id":"stop-receipt-r1","message":"must remain queued"}`)},
					{ID: "keep-future-stop", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"future-run"}`)},
				} {
					if _, err := queue.SendCommand(ctx, "s1", command); err != nil {
						t.Fatal(err)
					}
					retainedCommands[command.ID] = command
				}
				stop := runner.Command{ID: "observed-stop", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"stop-receipt-r1"}`)}
				if _, err := queue.SendCommand(ctx, "s1", stop); err != nil {
					t.Fatal(err)
				}
				waitStopReceipt(t, "WatchStop completed cancellation", func() bool { return !stopReceiptWatcherPresent() })
			}
			releaseServer()
			select {
			case err := <-done:
				if !errors.Is(err, injected) {
					t.Fatalf("original post-watch error not discoverable: %T: %v", err, err)
				}
				if test.http {
					var status *serverapi.StatusError
					if !errors.As(err, &status) || status.Code != 500 || status.Path != route {
						t.Fatalf("HTTP status error changed: %T: %v", err, err)
					}
				}
				var preclaim *PreclaimError
				var permanent *PermanentError
				if errors.As(err, &preclaim) || errors.As(err, &permanent) {
					t.Fatal("owned error unexpectedly retry-wrapped")
				}
			case <-time.After(5 * time.Second):
				t.Fatal("run did not finish")
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			starts, ends, receipts := 0, 0, 0
			var startSeq, endSeq, receiptSeq uint64
			for _, row := range history.Entries {
				var commandID string
				_ = json.Unmarshal(row.Extra["command_id"], &commandID)
				if _, retained := retainedCommands[commandID]; retained {
					t.Fatalf("fatal finalization applied unrelated command %s", commandID)
				}
				if string(row.Extra["run_id"]) != `"stop-receipt-r1"` {
					continue
				}
				switch row.Kind {
				case "run_start":
					starts++
					startSeq = row.LogSeq
				case "run_end":
					ends++
					endSeq = row.LogSeq
					wantStatus, wantReason := "interrupted", "runner_error"
					if test.stop {
						wantReason = "user_stop"
					}
					if string(row.Extra["status"]) != fmt.Sprintf("%q", wantStatus) || string(row.Extra["finish_reason"]) != fmt.Sprintf("%q", wantReason) {
						t.Fatalf("unexpected terminal outcome: %+v", row)
					}
				case "run_command":
					receipts++
					receiptSeq = row.LogSeq
					if commandID != "observed-stop" || row.ID != "stop-observed-stop" {
						t.Fatalf("receipt does not identify the actual StopRun: %+v", row)
					}
				}
			}
			wantReceipts := 0
			if test.stop {
				wantReceipts = 1
			}
			if starts != 1 || ends != 1 || receipts != wantReceipts || (test.stop && !(startSeq < receiptSeq && receiptSeq < endSeq)) {
				t.Fatalf("missing, duplicate, or misordered receipt: start=%d end=%d receipt=%d; start_seq=%d receipt_seq=%d end_seq=%d", starts, ends, receipts, startSeq, receiptSeq, endSeq)
			}
			checkRetained := func() {
				t.Helper()
				pending, err := queue.ReadCommandsAfter(context.Background(), "s1", "0")
				if err != nil || len(pending) != len(retainedCommands) {
					t.Fatalf("wrong retained commands: count=%d want=%d err=%v", len(pending), len(retainedCommands), err)
				}
				for _, message := range pending {
					want, ok := retainedCommands[message.Command.ID]
					if !ok || message.Command.Kind != want.Kind || string(message.Command.Payload) != string(want.Payload) {
						t.Fatalf("observed stop retained or unrelated command changed: %+v", message.Command)
					}
				}
			}
			checkRetained()
			check := context.Background()
			wantCalls := int32(1)
			if test.target == "hooks" {
				wantCalls = 2
			}
			if queue.Client.XLen(check, "runs:pending").Val() != 0 || queue.Client.XPending(check, "runs:pending", "runners").Val().Count != 0 ||
				queue.Client.Exists(check, "sess:{s1}:lease").Val() != 0 || queue.Client.ZCard(check, "user:{alice}:leases").Val() != 0 ||
				model.calls.Load() != 0 || service.calls.Load() != wantCalls {
				t.Fatal("run delivery, leases, or execution did not settle as expected")
			}
			// Use the original claim only. Do not submit/reissue a run or command.
			prepared := false
			duplicate, err := queue.StartClaim(check, workspace, engine.RunnerID, engine.UserLimit, claim, nil,
				func(context.Context, []sessions.Entry) error {
					prepared = true
					return errors.New("must not prepare terminal run")
				})
			if err != nil || duplicate != nil || prepared {
				t.Fatalf("terminal duplicate changed ownership: handle=%v err=%v prepared=%v", duplicate, err, prepared)
			}
			after, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil || len(after.Entries) != len(history.Entries) {
				t.Fatal("terminal duplicate changed durable history")
			}
			checkRetained()
		})
	}
}
