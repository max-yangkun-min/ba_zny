package loop

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

type replayServer struct {
	childServer
	query func(context.Context, any, any) error
}

func (s replayServer) SessionMaintenance(ctx context.Context, in, out any) error {
	return s.query(ctx, in, out)
}

func TestReplayRunOwnsDurableInputTailAndTerminal(t *testing.T) {
	for _, stopping := range []bool{false, true} {
		t.Run(map[bool]string{false: "complete", true: "stop"}[stopping], func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			path := filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl")
			if err := os.WriteFile(path, []byte("{\"kind\":\"session_header\",\"id\":\"s1\",\"log_seq\":1}\n"), 0600); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			entered, finish := make(chan struct{}), make(chan struct{})
			var calls atomic.Int32
			writes := runner.HistoryWrites{Workspace: workspace, Queue: queue}
			engine.Server = replayServer{childServer: engine.Server.(childServer), query: func(ctx context.Context, in, out any) error {
				payload := in.(map[string]any)
				if payload["operation"] == "replay-stop" {
					close(finish)
					return json.Unmarshal([]byte(`{"stopped":true}`), out)
				}
				calls.Add(1)
				metadata := payload["input_metadata"].(map[string]any)
				extra := map[string]json.RawMessage{}
				for _, key := range []string{"client_request_id", "input_run_id"} {
					extra[key], _ = json.Marshal(metadata[key])
				}
				if _, err := writes.Submit(ctx, "s1", "replay-input", "AppendRecord", runner.HistoryWrite{Record: sessions.Entry{Kind: "message", ID: "replayed-user", Message: json.RawMessage(`{"role":"user","content":"play"}`), Extra: extra}}); err != nil {
					return err
				}
				close(entered)
				if stopping {
					select {
					case <-finish:
					case <-ctx.Done():
						return ctx.Err()
					}
				}
				// The Python domain may still have queued tail records when its HTTP
				// result arrives. These must be drained before the owner writes run_end.
				if _, err := writes.Submit(ctx, "s1", "replay-tail", "AppendRecord", runner.HistoryWrite{Record: sessions.Entry{Kind: "message", ID: "replayed-tail", Message: json.RawMessage(`{"role":"assistant","content":"tail"}`)}}); err != nil {
					return err
				}
				if stopping {
					return json.Unmarshal([]byte(`{"interrupted":true}`), out)
				}
				return json.Unmarshal([]byte(`{"replay_state":{"status":"autonomous"}}`), out)
			}}
			request := runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "replay-one", Kind: "start", Input: &runner.ChatInput{StartReason: "replay", Message: json.RawMessage(`"play"`), ClientRequestID: "request-one"}}
			claim := claimChildRun(t, queue, request)
			done := make(chan error, 1)
			go func() { done <- engine.Run(ctx, claim) }()
			select {
			case <-entered:
			case err := <-done:
				t.Fatalf("owner returned before replay: %v", err)
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			if stopping {
				if _, err := queue.SendCommand(ctx, "s1", runner.Command{ID: "stop-replay", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"replay-one"}`)}); err != nil {
					t.Fatal(err)
				}
			}
			select {
			case err := <-done:
				if err != nil {
					t.Fatal(err)
				}
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			evidence, err := sessions.ReadRequestEvidenceAt(workspace, "s1", "request-one")
			if err != nil || evidence.Status != "consumed" || evidence.ExecutionID != "replay-one" {
				t.Fatalf("input identity: %+v %v", evidence, err)
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			tail, end := -1, -1
			for i, entry := range history.Entries {
				if entry.ID == "replayed-tail" {
					tail = i
				}
				if entry.Kind == "run_end" {
					end = i
				}
			}
			if tail < 0 || end <= tail {
				t.Fatalf("tail=%d end=%d", tail, end)
			}
			guard, err := sessions.TryHistoryGuard(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			guard.Close()
			// A redelivery of the same completed request must not re-enter Python.
			if err := engine.Run(ctx, claim); err != nil {
				t.Fatal(err)
			}
			if calls.Load() != 1 {
				t.Fatalf("replayed duplicate input %d times", calls.Load())
			}
		})
	}
}
