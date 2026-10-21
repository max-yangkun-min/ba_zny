package loop

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func recoveryChildFixture(t *testing.T, prefix string, count int, savedAnswer bool) (*Engine, runner.Redis, string, runner.RunRequest) {
	t.Helper()
	engine, queue, workspace, _ := childRunFixture(t, false)
	ctx := context.Background()
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "contract-crash", Kind: "start"})
	owned, err := queue.StartClaim(ctx, workspace, "lost", 2, claim, engine.Server.(childServer).spec.Raw)
	if err != nil {
		t.Fatal(err)
	}
	name := "Agent"
	if prefix == "workflow" {
		name = "Workflow"
	}
	parent, err := appendLoopMessage(ctx, owned, "root", "user-1", map[string]any{"role": "assistant", "tool_calls": []llm.ToolCall{orderedToolCall("parent", name, "{}")}})
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < count; i++ {
		loop := fmt.Sprintf("%s:step-%d", prefix, i)
		frozen := childSpec{SessionID: "s1", UserID: "alice", Description: "step", Prompt: "work", SystemPrompt: "child prompt", Provider: serverapi.Provider{Model: "old"}, ParentCallID: "parent", ParentTip: parent.ID, MaxTurns: 5, ChildRunID: loop, StartedAt: time.Now().UTC(), ContextAtoms: []serverapi.Atom{}, ToolNames: map[string]string{"Read": "builtin:Read"}}
		raw, _ := json.Marshal(frozen)
		start, err := sessions.LoopEntry("loop_started", sessions.LoopBoundary{RunID: "contract-crash", LoopName: loop, ParentLoopName: "root", Spec: raw})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = owned.Append(ctx, start); err != nil {
			t.Fatal(err)
		}
		if savedAnswer {
			if _, err = appendLoopMessage(ctx, owned, loop, parent.ID, map[string]any{"role": "assistant", "content": "INTERMEDIATE_STEP_OUTPUT"}); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err = owned.Close(ctx); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	recovery, err := runner.RecoveryRequest(history)
	if err != nil {
		t.Fatal(err)
	}
	return engine, queue, workspace, recovery
}

func TestRecoveryDoesNotPromoteWorkflowStepToWholeResult(t *testing.T) {
	engine, queue, workspace, recovery := recoveryChildFixture(t, "workflow", 2, true)
	engine.Model = steerTestModel(func(ctx context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
		if llm.CallIdentityFromContext(ctx).LoopName != "root" {
			t.Error("workflow step was resumed without its workflow")
		}
		raw, _ := json.Marshal(req.Messages)
		if !strings.Contains(string(raw), "工具执行结果未确认") || strings.Contains(string(raw), "INTERMEDIATE_STEP_OUTPUT") {
			t.Error("workflow result fabricated from a step")
		}
		return llm.Message{Role: "assistant", Content: "check workflow outcome"}, nil
	})
	if err := engine.Run(context.Background(), claimChildRun(t, queue, recovery)); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	results := 0
	for _, entry := range history.Entries {
		var message map[string]any
		_ = json.Unmarshal(entry.Message, &message)
		if message["role"] == "tool" && message["tool_call_id"] == "parent" {
			results++
			if !truthy(message["_result_unknown"]) {
				t.Error("workflow was marked successful")
			}
		}
	}
	if results != 1 {
		t.Fatalf("workflow parent results=%d", results)
	}
}

func TestRecoveredChildRetainsPreToolUseDenial(t *testing.T) {
	engine, queue, _, recovery := recoveryChildFixture(t, "agent", 1, false)
	engine.Server = hookChildServer{engine.Server.(childServer), true}
	tool := &hookedChildTool{deny: true}
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return tool, nil
	}
	childCalls := 0
	engine.Model = steerTestModel(func(ctx context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
		if llm.CallIdentityFromContext(ctx).LoopName == "root" {
			return llm.Message{Role: "assistant", Content: "root done"}, nil
		}
		childCalls++
		if childCalls == 1 {
			return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{orderedToolCall("read", "Read", `{"file_path":"private.txt"}`)}}, nil
		}
		raw, _ := json.Marshal(req.Messages)
		if !strings.Contains(string(raw), "blocked") {
			t.Error("hook denial was not returned to child")
		}
		return llm.Message{Role: "assistant", Content: "child done"}, nil
	})
	if err := engine.Run(context.Background(), claimChildRun(t, queue, recovery)); err != nil {
		t.Fatal(err)
	}
	tool.mu.Lock()
	defer tool.mu.Unlock()
	if tool.calls != 0 || len(tool.events) != 1 || childCalls != 2 {
		t.Fatalf("recovery bypassed hooks: tools=%d events=%v child=%d", tool.calls, tool.events, childCalls)
	}
}

func TestRecoveryKeepsValidatedTerminalWithoutAnotherModelCall(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	service := engine.Server.(childServer)
	service.spec.Headless = true
	service.spec.MaxTurns = 1
	engine.Server = service
	ctx := context.Background()
	yes := true
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "terminal-crash", Kind: "start", Input: &runner.ChatInput{Headless: &yes}})
	owned, err := queue.StartClaim(ctx, workspace, "lost", 2, claim, json.RawMessage(`{"session_id":"s1","user_id":"alice","headless":true}`))
	if err != nil {
		t.Fatal(err)
	}
	step, _ := sessions.StepEntry("step_start", sessions.StepBoundary{RunID: "terminal-crash", TurnID: "submit-turn", StepIndex: 0, TurnLimit: 1})
	if _, err = owned.Append(ctx, step); err != nil {
		t.Fatal(err)
	}
	if _, err = owned.Append(ctx, sessions.Entry{Kind: "message", ID: "submit-turn", ParentID: "user-1", LoopName: "root", Message: json.RawMessage(`{"role":"assistant","tool_calls":[{"id":"submitted","function":{"name":"submit_result","arguments":"{}"}},{"id":"outstanding","function":{"name":"Bash","arguments":"{}"}}]}`)}); err != nil {
		t.Fatal(err)
	}
	payload := map[string]any{"result": map[string]any{"report": "saved-report.csv"}, "description": "already validated", "err_msg": ""}
	state := runState{e: engine, handle: owned, spec: service.spec, branchTip: "submit-turn", lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"}}
	task := &scheduledTool{call: orderedToolCall("submitted", "submit_result", "{}"), name: "headless:submit_result"}
	if err = state.recordTool(ctx, owned, task, ToolResult{Output: `{"status":"submitted"}`, Terminal: payload}, false); err != nil {
		t.Fatal(err)
	}
	if err = owned.Close(ctx); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	recovery, err := runner.RecoveryRequest(history)
	if err != nil {
		t.Fatal(err)
	}
	engine.Model = steerTestModel(func(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
		t.Error("accepted submission regenerated")
		return llm.Message{}, fmt.Errorf("provider unavailable")
	})
	if err = engine.Run(ctx, claimChildRun(t, queue, recovery)); err != nil {
		t.Fatal(err)
	}
	history, _ = sessions.ReadRootHistoryAt(workspace, "s1")
	expected, _ := json.Marshal(payload)
	for _, entry := range history.Entries {
		if entry.Kind == "run_end" {
			if string(entry.Extra["structured_result"]) != string(expected) || string(entry.Extra["status"]) != `"completed"` {
				t.Fatalf("validated result lost: %v", entry.Extra)
			}
			return
		}
	}
	t.Fatal("terminal outcome missing")
}
