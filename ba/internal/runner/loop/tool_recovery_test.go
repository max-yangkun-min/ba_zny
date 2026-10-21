package loop

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type panicAfterReleaseTool struct{ *steerTestTool }

func (s panicAfterReleaseTool) Call(ctx context.Context, loop, name, id string, args map[string]any) ToolResult {
	result := s.steerTestTool.Call(ctx, loop, name, id, args)
	if !result.IsError {
		panic("tool crashed")
	}
	return result
}

func TestToolPanicSettlesOriginalAndDependentCalls(t *testing.T) {
	for _, steer := range []bool{false, true} {
		t.Run(fmt.Sprint("steer=", steer), func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			service := engine.Server.(childServer)
			service.spec.ToolNames = map[string]string{"Work": "lazy:run"}
			engine.Server = service
			tool := panicAfterReleaseTool{&steerTestTool{entered: make(chan struct{}), release: make(chan struct{})}}
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return tool, nil
			}
			var calls atomic.Int32
			followup := make(chan struct{})
			engine.Model = steerTestModel(func(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
				if calls.Add(1) == 1 {
					tools := []llm.ToolCall{orderedToolCall("held", "Work", "{}")}
					if steer {
						tools = append(tools, orderedToolCall("next", "Work", "{}"), orderedToolCall("third", "Work", "{}"))
					}
					return llm.Message{Role: "assistant", ToolCalls: tools}, nil
				}
				if calls.Load() == 2 {
					close(followup)
				}
				return llm.Message{Role: "assistant", Content: "continue"}, nil
			})
			ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
			defer cancel()
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "panic", Kind: "start"})
			done := make(chan error, 1)
			go func() { done <- engine.Run(ctx, claim) }()
			awaitTestSignal(t, ctx, tool.entered)
			if steer {
				if _, err := queue.SendCommand(ctx, "s1", runner.Command{ID: "steer", Kind: "AppendInput", Payload: json.RawMessage(`{"run_id":"panic","message":"new direction"}`)}); err != nil {
					t.Fatal(err)
				}
				awaitTestSignal(t, ctx, followup)
			}
			close(tool.release)
			select {
			case err := <-done:
				if err == nil {
					t.Fatal("panic did not fail run")
				}
			case <-ctx.Done():
				t.Fatal("run stuck")
			}
			if tool.calls.Load() != 1 {
				t.Fatalf("dependent executed: %d", tool.calls.Load())
			}
			assertRecoveredTool(t, ctx, queue, workspace, "held", unknownToolOutcome)
			owner, err := queue.LeaseOwner(ctx, "s1")
			if err != nil || owner != "" {
				t.Fatalf("owner=%q err=%v", owner, err)
			}
		})
	}
}

type recoveryCommitServer struct {
	childServer
	confirm func()
}

func (s recoveryCommitServer) CommitWorkspaceChange(context.Context, serverapi.Lookup, string) error {
	s.confirm()
	return nil
}

func TestToolResultWriteFailureRetainsOutcomeWithoutRepeatingRecords(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "write-failure", Kind: "start"})
	owned, err := queue.StartClaim(ctx, workspace, "runner", 2, claim, json.RawMessage(`{"mode":"executing"}`))
	if err != nil {
		t.Fatal(err)
	}
	defer owned.Close(context.Background())
	historyFile := filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl")
	confirmations := 0
	engine.Server = recoveryCommitServer{childServer: engine.Server.(childServer), confirm: func() {
		confirmations++
		if err := os.Rename(historyFile, historyFile+".saved"); err != nil {
			t.Fatal(err)
		}
		if err := os.Mkdir(historyFile, 0700); err != nil {
			t.Fatal(err)
		}
	}}
	r := &runState{e: engine, ctx: ctx, workCtx: ctx, cancelWork: cancel, handle: owned, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"}, branchTip: "user-1", review: &planReviewer{}}
	call := orderedToolCall("held", "Work", "{}")
	entry, err := appendMessage(ctx, owned, r.branchTip, llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}})
	if err != nil {
		t.Fatal(err)
	}
	r.branchTip = entry.ID
	task := &scheduledTool{call: call, name: "workspace:CD", displayName: "workspace:CD", done: make(chan toolOutcome, 1), proceed: true}
	r.activeTools = map[*scheduledTool]bool{task: true}
	r.pendingTools = []*scheduledTool{task}
	if err := r.recordTool(ctx, owned, task, ToolResult{Output: "pending"}, true); err != nil {
		t.Fatal(err)
	}
	task.done <- toolOutcome{result: ToolResult{Output: "original output", AppendRecords: []sessions.Entry{{Kind: "workspace_change", Extra: map[string]json.RawMessage{"data": json.RawMessage(`{"to":"/new"}`)}}}}}
	if _, err := r.collectTools(); err == nil {
		t.Fatal("expected result write failure")
	}
	if !r.activeTools[task] || task.outcome == nil || task.outcome.result.Output != "original output" {
		t.Fatal("received outcome lost before final record")
	}
	// A failed cleanup must also retain the received outcome without reading
	// the already-drained completion channel again.
	if err := r.closeTools(context.Background(), owned); err == nil {
		t.Fatal("expected cleanup write failure")
	}
	if !r.activeTools[task] || task.outcome == nil {
		t.Fatal("cleanup discarded an uncommitted outcome")
	}
	// Storage becomes writable before the next finalization attempt.
	if err := os.Remove(historyFile); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(historyFile+".saved", historyFile); err != nil {
		t.Fatal(err)
	}
	if err := r.closeTools(context.Background(), owned); err != nil {
		t.Fatal(err)
	}
	if len(r.activeTools) != 0 || task.outcome != nil || confirmations != 1 {
		t.Fatalf("active=%d confirmations=%d", len(r.activeTools), confirmations)
	}
	if len(r.messages) != 2 || !strings.Contains(fmt.Sprint(r.messages[1]), "original output") {
		t.Fatalf("context lost recovery: %v", r.messages)
	}
	if err := owned.EndWithOutcome(context.Background(), sessions.RunOutcome{Status: "failed", FinishReason: "runner_error"}); err != nil {
		t.Fatal(err)
	}
	assertRecoveredTool(t, context.Background(), queue, workspace, "held", "工具结果未能完整保存。\noriginal output")
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	records := 0
	for _, entry := range history.Entries {
		if entry.Kind == "workspace_change" {
			records++
		}
	}
	if records != 1 {
		t.Fatalf("workspace records replayed: %d", records)
	}
}

func assertRecoveredTool(t *testing.T, ctx context.Context, queue runner.Redis, workspace, id, want string) {
	t.Helper()
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	rows, err := queue.Client.XRange(ctx, "sess:{s1}:evt", "-", "+").Result()
	if err != nil {
		t.Fatal(err)
	}
	stream := projections.NewHistoryReducer(projections.NewProjectionBuilder(nil, nil))
	replay := projections.NewHistoryReducer(projections.NewProjectionBuilder(nil, nil))
	var entries []map[string]any
	for _, entry := range history.Entries {
		raw, _ := json.Marshal(entry)
		var m map[string]any
		_ = json.Unmarshal(raw, &m)
		entries = append(entries, m)
	}
	if err := replay.Append(entries, nil); err != nil {
		t.Fatal(err)
	}
	for _, row := range rows {
		var event runner.Event
		if err := json.Unmarshal([]byte(fmt.Sprint(row.Values["payload"])), &event); err != nil {
			t.Fatal(err)
		}
		if event.LogSeq == 0 {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal(event.Payload, &m); err != nil {
			t.Fatal(err)
		}
		if err := stream.Append([]map[string]any{m}, nil); err != nil {
			t.Fatal(err)
		}
	}
	for _, reducer := range []*projections.HistoryReducer{stream, replay} {
		found := 0
		for _, turn := range reducer.Turns() {
			for _, call := range turn.ToolCalls {
				if call.Status == projections.ToolPending {
					t.Fatalf("tool %s still pending", call.ID)
				}
				if call.ID == id {
					found++
					if call.Status != projections.ToolError || call.Result != want {
						t.Fatalf("result=%+v want=%q", call, want)
					}
				}
			}
		}
		if found != 1 {
			t.Fatalf("tool ownership count=%d", found)
		}
	}
}
