package loop

import (
	"context"
	"encoding/json"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestCrashRecoveryPreservesDurableResultsAndControls(t *testing.T) {
	for _, scenario := range []string{"generation", "unknown_tool", "saved_tool", "final_answer", "stop", "question"} {
		t.Run(scenario, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			request := runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "crashed", Kind: "start"}
			claim := claimChildRun(t, queue, request)
			owned, err := queue.StartClaim(ctx, workspace, "lost-runner", 2, claim, engine.Server.(childServer).spec.Raw)
			if err != nil || owned == nil {
				t.Fatalf("start: %v", err)
			}
			tip := "user-1"
			appendMessage := func(message map[string]any) {
				entry, err := appendLoopMessage(ctx, owned, "root", tip, message)
				if err != nil {
					t.Fatal(err)
				}
				tip = entry.ID
			}
			switch scenario {
			case "unknown_tool", "saved_tool", "question":
				appendMessage(map[string]any{"role": "assistant", "tool_calls": []llm.ToolCall{orderedToolCall("original", "Work", "{}")}})
				if scenario == "saved_tool" {
					appendMessage(map[string]any{"role": "tool", "tool_call_id": "original", "content": "CONFIRMED_RESULT"})
				}
				if scenario == "question" {
					appendMessage(map[string]any{"role": "tool", "tool_call_id": "original", "content": "waiting", "_pause_tool_data": map[string]any{"tool_call_id": "original", "questions": []any{map[string]any{"question": "Proceed?"}}}})
				}
			case "final_answer":
				appendMessage(map[string]any{"role": "assistant", "content": "ALREADY_FINISHED"})
			case "stop":
				if _, err = queue.SendCommand(ctx, "s1", runner.Command{ID: "stop-before-crash", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"crashed"}`)}); err != nil {
					t.Fatal(err)
				}
			}
			if scenario == "generation" {
				// The consumed input can be outside the active branch after compaction.
				_, err = owned.Append(ctx, sessions.Entry{Kind: "message", ID: "consumed-input", ParentID: tip, LoopName: "root",
					Message: json.RawMessage(`{"role":"user","content":"steer before crash"}`),
					Extra:   map[string]json.RawMessage{"run_id": json.RawMessage(`"crashed"`), "command_id": json.RawMessage(`"steer-command"`), "client_request_id": json.RawMessage(`"latest-input"`)}})
				if err != nil {
					t.Fatal(err)
				}
				appendMessage(map[string]any{"role": "user", "content": "compacted context"})
			}
			// Release only the owner, deliberately omitting run_end (a crash boundary).
			if err = owned.Close(ctx); err != nil {
				t.Fatal(err)
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			recoverRequest, err := runner.RecoveryRequest(history)
			if err != nil {
				t.Fatal(err)
			}
			recovery := claimChildRun(t, queue, recoverRequest)
			duplicate := claimChildRun(t, queue, recoverRequest)
			var calls atomic.Int32
			engine.Model = steerTestModel(func(modelCtx context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
				calls.Add(1)
				if scenario == "generation" && llm.CallIdentityFromContext(modelCtx).RequestID != "latest-input" {
					t.Error("recovery lost consumed input identity")
				}
				raw, _ := json.Marshal(req.Messages)
				if scenario == "unknown_tool" && !strings.Contains(string(raw), "工具执行结果未确认") {
					t.Error("unknown side effect was silently replayed or lost")
				}
				if scenario == "saved_tool" && !strings.Contains(string(raw), "CONFIRMED_RESULT") {
					t.Error("confirmed result was lost")
				}
				return llm.Message{Role: "assistant", Content: "recovered"}, nil
			})
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return resultTool{ToolResult{Output: "unused"}}, nil
			}
			if err = engine.Run(ctx, recovery); err != nil {
				t.Fatal(err)
			}
			if err = engine.Run(ctx, duplicate); err != nil {
				t.Fatal(err)
			}
			history, err = sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			counts := map[string]int{}
			var status string
			for _, entry := range history.Entries {
				counts[entry.Kind]++
				if entry.Kind == "run_end" {
					_ = json.Unmarshal(entry.Extra["status"], &status)
				}
			}
			if counts["run_start"] != 1 || counts["run_recovered"] != 1 || counts["run_end"] != 1 {
				t.Fatalf("duplicate continuation: %v", counts)
			}
			want := "completed"
			wantCalls := int32(1)
			if scenario == "stop" {
				want = "interrupted"
				wantCalls = 0
			}
			if scenario == "question" {
				want = "waiting_for_input"
				wantCalls = 0
			}
			if scenario == "final_answer" {
				wantCalls = 0
			}
			if status != want || calls.Load() != wantCalls {
				t.Fatalf("status=%s calls=%d", status, calls.Load())
			}
			if scenario == "question" && len(sessions.PendingQuestions(history)) != 1 {
				t.Fatal("recovered question cannot be answered")
			}
		})
	}
}

// A tool which ignores cancellation must not retain the history lock forever.
type uncooperativeTool struct{ entered, release chan struct{} }

func (t uncooperativeTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	close(t.entered)
	<-t.release
	return ToolResult{Output: "late side effect"}
}
func (t uncooperativeTool) Close() error { <-t.release; return nil }

func TestStopReleasesOwnerWhenToolIgnoresCancellation(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	service := engine.Server.(childServer)
	service.spec.ToolNames = map[string]string{"Bash": "builtin:Bash"}
	engine.Server = service
	engine.Model = toolOnlyModel{}
	engine.ToolStopGrace = 20 * time.Millisecond
	tool := uncooperativeTool{make(chan struct{}), make(chan struct{})}
	defer close(tool.release)
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return tool, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "uncooperative", Kind: "start"})
	done := make(chan error, 1)
	go func() { done <- engine.Run(ctx, claim) }()
	awaitTestSignal(t, ctx, tool.entered)
	if _, err := queue.SendCommand(ctx, "s1", runner.Command{ID: "stop", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"uncooperative"}`)}); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("uncooperative tool retained owner")
	}
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	history, err := writer.History()
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(history.Entries)
	if !strings.Contains(string(raw), `"_result_unknown":true`) {
		t.Fatalf("missing uncertainty: %s", raw)
	}
}

func TestCrashRecoveryFinishesChildWithoutRepeatingSavedAnswer(t *testing.T) {
	for _, ended := range []bool{false, true} {
		t.Run(map[bool]string{false: "before_loop_end", true: "after_loop_end"}[ended], func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "child-crash", Kind: "start"})
			owned, err := queue.StartClaim(ctx, workspace, "lost-child", 2, claim, engine.Server.(childServer).spec.Raw)
			if err != nil {
				t.Fatal(err)
			}
			parent, err := appendLoopMessage(ctx, owned, "root", "user-1", map[string]any{"role": "assistant", "tool_calls": []llm.ToolCall{orderedToolCall("fork", "Agent", `{"description":"task","prompt":"work"}`)}})
			if err != nil {
				t.Fatal(err)
			}
			frozen := childSpec{SessionID: "s1", UserID: "alice", Description: "task", Prompt: "work", SystemPrompt: "child prompt", Provider: serverapi.Provider{Model: "old"}, ParentCallID: "fork", ParentTip: parent.ID, MaxTurns: 5, ChildRunID: "child", StartedAt: time.Now().UTC()}
			raw, _ := json.Marshal(frozen)
			start, err := sessions.LoopEntry("loop_started", sessions.LoopBoundary{RunID: "child-crash", LoopName: "agent:recover", ParentLoopName: "root", Spec: raw})
			if err != nil {
				t.Fatal(err)
			}
			if _, err = owned.Append(ctx, start); err != nil {
				t.Fatal(err)
			}
			if _, err = appendLoopMessage(ctx, owned, "agent:recover", parent.ID, map[string]any{"role": "assistant", "content": "CHILD_ALREADY_SAVED"}); err != nil {
				t.Fatal(err)
			}
			if ended {
				end, _ := sessions.LoopEntry("loop_ended", sessions.LoopBoundary{RunID: "child-crash", LoopName: "agent:recover", ParentLoopName: "root"})
				end.Extra["result"], _ = json.Marshal("CHILD_ALREADY_SAVED")
				if _, err = owned.Append(ctx, end); err != nil {
					t.Fatal(err)
				}
			}
			if err = owned.Close(ctx); err != nil {
				t.Fatal(err)
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			request, err := runner.RecoveryRequest(history)
			if err != nil {
				t.Fatal(err)
			}
			source := &liveSourceFixture{childServer: engine.Server.(childServer), choice: "new-model"}
			engine.Server = source
			calls := 0
			engine.Model = steerTestModel(func(ctx context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
				calls++
				if llm.CallIdentityFromContext(ctx).LoopName != "root" {
					t.Error("saved child answer was regenerated")
				}
				raw, _ := json.Marshal(req.Messages)
				if !strings.Contains(string(raw), "CHILD_ALREADY_SAVED") || req.Model != "new-model" {
					t.Error("child result or new model missing")
				}
				return llm.Message{Role: "assistant", Content: "finished"}, nil
			})
			if err = engine.Run(ctx, claimChildRun(t, queue, request)); err != nil {
				t.Fatal(err)
			}
			if calls != 1 {
				t.Fatalf("model calls=%d", calls)
			}
			history, _ = sessions.ReadRootHistoryAt(workspace, "s1")
			paired := 0
			for _, entry := range history.Entries {
				var message map[string]any
				_ = json.Unmarshal(entry.Message, &message)
				if message["role"] == "tool" && message["tool_call_id"] == "fork" {
					paired++
				}
			}
			if paired != 1 {
				t.Fatalf("parent results=%d", paired)
			}
		})
	}
}

func TestCrashRecoveryPreservesTurnBudgetAndPairsInterruptedStep(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	ctx := context.Background()
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "budget-crash", Kind: "start"})
	owned, err := queue.StartClaim(ctx, workspace, "lost", 2, claim, engine.Server.(childServer).spec.Raw)
	if err != nil {
		t.Fatal(err)
	}
	step, _ := sessions.StepEntry("step_start", sessions.StepBoundary{RunID: "budget-crash", TurnID: "last-turn", StepIndex: 0, TurnLimit: 1})
	if _, err = owned.Append(ctx, step); err != nil {
		t.Fatal(err)
	}
	if _, err = owned.Append(ctx, sessions.Entry{Kind: "message", ID: "last-turn", ParentID: "user-1", LoopName: "root", Message: json.RawMessage(`{"role":"assistant","tool_calls":[{"id":"call","function":{"name":"Work","arguments":"{}"}}]}`)}); err != nil {
		t.Fatal(err)
	}
	if _, err = appendLoopMessage(ctx, owned, "root", "last-turn", map[string]any{"role": "tool", "tool_call_id": "call", "content": "saved"}); err != nil {
		t.Fatal(err)
	}
	if err = owned.Close(ctx); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	request, err := runner.RecoveryRequest(history)
	if err != nil {
		t.Fatal(err)
	}
	calls := 0
	engine.Model = steerTestModel(func(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
		calls++
		return llm.Message{Content: "must not exceed saved budget"}, nil
	})
	if err = engine.Run(ctx, claimChildRun(t, queue, request)); err != nil {
		t.Fatal(err)
	}
	history, _ = sessions.ReadRootHistoryAt(workspace, "s1")
	ends := 0
	for _, entry := range history.Entries {
		if entry.Kind == "step_end" {
			ends++
		}
	}
	if calls != 0 || ends != 1 {
		t.Fatalf("budget reset or unpaired step: calls=%d ends=%d", calls, ends)
	}
}

func TestCrashRecoveryWaitsForAnswerThenResumesUnfinishedSibling(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	ctx := context.Background()
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "parallel-crash", Kind: "start"})
	owned, err := queue.StartClaim(ctx, workspace, "lost", 2, claim, engine.Server.(childServer).spec.Raw)
	if err != nil {
		t.Fatal(err)
	}
	parent, err := appendLoopMessage(ctx, owned, "root", "user-1", map[string]any{"role": "assistant", "tool_calls": []llm.ToolCall{orderedToolCall("fork-question", "Agent", "{}"), orderedToolCall("fork-work", "Agent", "{}")}})
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"question", "work"} {
		loop := "agent:" + name
		frozen := childSpec{SessionID: "s1", UserID: "alice", Description: name, Prompt: name, SystemPrompt: "child prompt", Provider: serverapi.Provider{Model: "old"}, ParentCallID: "fork-" + name, ParentTip: parent.ID, MaxTurns: 5, ChildRunID: loop, StartedAt: time.Now().UTC(), ContextAtoms: []serverapi.Atom{}, ToolNames: map[string]string{"Work": "lazy:work", "AskUserQuestion": "builtin:AskUserQuestion"}}
		raw, _ := json.Marshal(frozen)
		start, err := sessions.LoopEntry("loop_started", sessions.LoopBoundary{RunID: "parallel-crash", LoopName: loop, ParentLoopName: "root", Spec: raw})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = owned.Append(ctx, start); err != nil {
			t.Fatal(err)
		}
		call := orderedToolCall("side-effect", "Work", "{}")
		if name == "question" {
			call = orderedToolCall("question-call", "AskUserQuestion", `{"questions":[{"question":"Proceed?"}]}`)
		}
		if _, err = appendLoopMessage(ctx, owned, loop, parent.ID, map[string]any{"role": "assistant", "content": "SAVED_PARTIAL_WORK", "tool_calls": []llm.ToolCall{call}}); err != nil {
			t.Fatal(err)
		}
		if name == "question" {
			pause := map[string]any{"tool_call_id": "question-call", "parent_fork_tool_call_id": "fork-question", "source_loop": map[string]any{"name": loop}, "questions": []any{map[string]any{"question": "Proceed?"}}}
			data, _ := json.Marshal(map[string]any{"child_loop_name": loop, "child_pause_tool_call_id": "question-call", "parent_fork_tool_call_id": "fork-question", "pause_tool_data": pause})
			anchor, _ := json.Marshal(parent.ID)
			if _, err = owned.Append(ctx, sessions.Entry{Kind: "child_pause", LoopName: "root", Extra: map[string]json.RawMessage{"data": data, "parent_tip": anchor}}); err != nil {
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
	calls := map[string]int{}
	engine.Server = &liveSourceFixture{childServer: engine.Server.(childServer), choice: "new"}
	engine.Model = steerTestModel(func(ctx context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
		loop := llm.CallIdentityFromContext(ctx).LoopName
		calls[loop]++
		if req.Model != "new" {
			t.Error("resumed child used old model")
		}
		if loop == "root" {
			raw, _ := json.Marshal(req.Messages)
			if !strings.Contains(string(raw), "agent:question done") || !strings.Contains(string(raw), "agent:work done") {
				t.Error("a sibling result was detached from the parent branch")
			}
		}
		if loop == "agent:work" {
			raw, _ := json.Marshal(req.Messages)
			if !strings.Contains(string(raw), "工具执行结果未确认") || !strings.Contains(string(raw), "SAVED_PARTIAL_WORK") {
				t.Error("sibling lost its durable checkpoint")
			}
		}
		return llm.Message{Role: "assistant", Content: loop + " done"}, nil
	})
	if err = engine.Run(ctx, claimChildRun(t, queue, recovery)); err != nil {
		t.Fatal(err)
	}
	if len(calls) != 0 {
		t.Fatal("recovery bypassed unanswered question")
	}
	persistChildAnswer(t, workspace, "question-call", "Proceed")
	if err = engine.Run(ctx, claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "answer", Kind: "start", Input: &runner.ChatInput{StartReason: "ask-user-resume"}})); err != nil {
		t.Fatal(err)
	}
	if calls["agent:question"] != 1 || calls["agent:work"] != 1 || calls["root"] != 1 {
		t.Fatalf("unfinished sibling was abandoned: %v", calls)
	}
}
