package loop

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
)

type queuedIdentityModel struct{ requests []llm.Request }

func (m *queuedIdentityModel) Complete(_ context.Context, request llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.requests = append(m.requests, request)
	return llm.Message{Role: "assistant", Content: "done"}, nil
}

func TestRequeuedInputAndLateSupplementShareOneDurableIdentity(t *testing.T) {
	for _, lateFirst := range []bool{false, true} {
		t.Run(map[bool]string{false: "initial-first", true: "late-command-first"}[lateFirst], func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			ctx := context.Background()
			oldClaim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "A", Kind: "start"})
			owned, err := queue.StartClaim(ctx, workspace, "runner", 2, oldClaim, json.RawMessage(`{"mode":"executing"}`))
			if err != nil {
				t.Fatal(err)
			}
			before, err := owned.Entries()
			if err != nil {
				t.Fatal(err)
			}
			tip := sessions.HistoryFromEntries(before).ActiveBranch
			if err = owned.AppendEnd(ctx, sessions.RunOutcome{Status: "completed"}); err != nil {
				t.Fatal(err)
			}
			if _, err = queue.SendCommand(ctx, "s1", runner.Command{ID: "queue-Q", Kind: "AppendInput", Payload: json.RawMessage(`{"run_id":"A","message":"queued unique question"}`)}); err != nil {
				t.Fatal(err)
			}
			if lateFirst {
				written, _, err := owned.DrainRunCommands(ctx, "A", tip, false)
				if err != nil || len(written) != 1 {
					t.Fatalf("late receipt: %v %v", written, err)
				}
			}
			if err = owned.Close(ctx); err != nil {
				t.Fatal(err)
			}
			model := &queuedIdentityModel{}
			engine.Model = model
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "B", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"queued unique question"`), CommandID: "queue-Q"}})
			if err = engine.Run(ctx, claim); err != nil {
				t.Fatal(err)
			}
			if len(model.requests) != 1 {
				t.Fatalf("model requests=%d", len(model.requests))
			}
			count := 0
			for _, raw := range model.requests[0].Messages {
				message, ok := raw.(map[string]any)
				if !ok || message["role"] != "user" {
					continue
				}
				encoded, _ := json.Marshal(message["content"])
				if strings.Contains(string(encoded), "queued unique question") {
					count++
				}
			}
			if count != 1 {
				t.Fatalf("queued content reached model %d times: %#v", count, model.requests[0].Messages)
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			receipts := 0
			for _, entry := range history.ActiveBranchEntries() {
				var id string
				_ = json.Unmarshal(entry.Extra["command_id"], &id)
				if entry.Kind == "message" && id == "queue-Q" {
					receipts++
				}
			}
			if receipts != 1 {
				t.Fatalf("queue durable receipts=%d", receipts)
			}
			pending, err := queue.ReadCommandsAfter(ctx, "s1", "0")
			if err != nil || len(pending) != 0 {
				t.Fatalf("late command was not acknowledged: %+v %v", pending, err)
			}
		})
	}
}
