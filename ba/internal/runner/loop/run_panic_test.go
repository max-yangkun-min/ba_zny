package loop

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type panicAfterStartServer struct {
	Server
	entered, release chan struct{}
}

func (s panicAfterStartServer) LoadContextAtoms(context.Context, serverapi.Lookup) ([]serverapi.Atom, error) {
	close(s.entered)
	<-s.release
	panic("after start")
}

func TestRunPanicAfterStartEndsRunnerError(t *testing.T) {
	characterizeRunPanic(t, false, "runner_error")
}
func TestRunPanicAfterObservedStop(t *testing.T) { characterizeRunPanic(t, true, "user_stop") }

func characterizeRunPanic(t *testing.T, stop bool, wantReason string) {
	t.Helper()
	engine, queue, workspace, _ := childRunFixture(t, false)
	gate := panicAfterStartServer{engine.Server, make(chan struct{}), make(chan struct{})}
	engine.Server = gate
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "panic-start", Kind: "start"})
	done := make(chan error, 1)
	go func() { done <- engine.Run(context.Background(), claim) }()
	select {
	case <-gate.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("run did not reach admitted context load")
	}
	if stop {
		waitStopReceipt(t, "watcher start", stopReceiptWatcherPresent)
		if _, err := queue.SendCommand(context.Background(), "s1", runner.Command{ID: "panic-stop-command", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"panic-start"}`)}); err != nil {
			t.Fatal(err)
		}
		waitStopReceipt(t, "observed stop", func() bool { return !stopReceiptWatcherPresent() })
	}
	close(gate.release)
	select {
	case err := <-done:
		if err == nil || !strings.Contains(err.Error(), "run panic: after start") {
			t.Fatalf("panic error=%v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("panic did not settle")
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	ends, receipts := 0, 0
	for _, entry := range history.Entries {
		if entry.Kind == "run_command" {
			receipts++
			var commandID string
			if err := json.Unmarshal(entry.Extra["command_id"], &commandID); err != nil {
				t.Fatal(err)
			}
			if commandID != "panic-stop-command" {
				t.Fatalf("stop receipt=%q", commandID)
			}
		}
		if entry.Kind == "run_end" {
			ends++
			var reason string
			if err := json.Unmarshal(entry.Extra["finish_reason"], &reason); err != nil {
				t.Fatal(err)
			}
			if reason != wantReason {
				t.Fatalf("finish_reason=%q want=%q", reason, wantReason)
			}
			if stop && receipts != 1 {
				t.Fatal("run_end preceded stop receipt")
			}
		}
	}
	wantReceipts := 0
	if stop {
		wantReceipts = 1
	}
	if ends != 1 || receipts != wantReceipts {
		t.Fatalf("ends=%d receipts=%d", ends, receipts)
	}
	if queue.Client.Exists(context.Background(), "sess:s1:lease").Val() != 0 {
		t.Fatal("panic leaked lease")
	}
	guard, err := sessions.TryHistoryGuard(workspace, "s1")
	if err != nil {
		t.Fatalf("panic leaked history lock: %v", err)
	}
	guard.Close()
}
