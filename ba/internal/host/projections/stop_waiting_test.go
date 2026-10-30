package projections

import (
	"testing"
	"time"
)

func TestInterruptedQuestionWaitMatchesLiveAndHistory(t *testing.T) {
	at := time.Date(2026, 10, 29, 0, 0, 0, 0, time.UTC)
	call := map[string]any{"id": "q", "function": map[string]any{"name": "AskUserQuestion", "arguments": "{}"}}
	pause := map[string]any{"name": "AskUserQuestion", "tool_call_id": "q"}
	live := NewBuilder(BuilderOptions{})
	live.OnEvent(testEvent("loop:turn", at, map[string]any{"loop_name": "root", "turn_id": "question"}))
	live.OnEvent(testEvent("llm:response:done", at, map[string]any{"loop_name": "root", "tool_calls": []any{call}}))
	live.OnEvent(testEvent("run_end", at, map[string]any{"loop_name": "root", "status": "waiting_for_input", "pause_tool_data": pause}))
	live.OnEvent(testEvent("run_end", at, map[string]any{"loop_name": "root", "status": "interrupted"}))
	history, err := NewBuilder(BuilderOptions{}).FromHistory([]map[string]any{
		{"id": "question", "kind": "message", "loop_name": "root", "message": map[string]any{"role": "assistant", "content": "", "tool_calls": []any{call}}},
		{"kind": "run_end", "status": "waiting_for_input", "pause_tool_data": pause},
		{"kind": "run_end", "status": "interrupted"},
	})
	if err != nil || len(history) != 1 {
		t.Fatalf("history=%+v err=%v", history, err)
	}
	for _, turn := range []*TurnProjection{live.LatestTurns["root"], &history[0]} {
		if turn == nil || turn.Status != StatusInterrupted || len(turn.ToolCalls) != 1 || turn.ToolCalls[0].Status != ToolCancelled {
			t.Fatalf("cancelled wait still projected as pending: %+v", turn)
		}
	}
}

func TestInterruptedChildQuestionClearsLiveHistoryAndDeferredWaits(t *testing.T) {
	records := []map[string]any{
		{"kind": "message", "id": "root", "loop_name": "root", "message": map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{"id": "fork", "function": map[string]any{"name": "Agent", "arguments": "{}"}}}}},
		{"kind": "message", "id": "child", "loop_name": "agent:child", "message": map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{"id": "ask-child", "function": map[string]any{"name": "AskUserQuestion", "arguments": "{}"}}}}},
		{"kind": "child_pause", "loop_name": "root", "data": map[string]any{"parent_fork_tool_call_id": "fork", "pause_tool_data": map[string]any{"name": "AskUserQuestion", "tool_call_id": "ask-child", "source_loop": map[string]any{"name": "agent:child", "description": "child"}}}},
	}
	interrupted := map[string]any{"kind": "run_end", "status": "interrupted", "loop_name": "root"}
	live := NewBuilder(BuilderOptions{})
	if err := live.Bootstrap(records); err != nil {
		t.Fatal(err)
	}
	if _, err := live.OnRecordWithError(interrupted); err != nil {
		t.Fatal(err)
	}
	history := NewHistoryReducer(NewBuilder(BuilderOptions{}))
	if err := history.Append(append(records, interrupted), nil); err != nil {
		t.Fatal(err)
	}
	// A later child append must not recreate a deferred pause.
	if err := history.Append([]map[string]any{{"kind": "message", "id": "later", "loop_name": "agent:other", "message": map[string]any{"role": "assistant", "content": "done"}}}, nil); err != nil {
		t.Fatal(err)
	}
	for _, turn := range append([]TurnProjection{*live.LatestTurns["root"], *live.LatestTurns["agent:child"]}, history.Turns()...) {
		for _, call := range turn.ToolCalls {
			if call.Status == ToolAwaitingAnswer {
				t.Fatalf("restored cancelled wait: %+v", turn)
			}
		}
	}
	separate := NewHistoryReducer(NewBuilder(BuilderOptions{}))
	if err := separate.Append([]map[string]any{records[0], records[2], interrupted, records[1]}, nil); err != nil {
		t.Fatal(err)
	}
	for _, turn := range separate.Turns() {
		for _, call := range turn.ToolCalls {
			if call.Status != ToolCancelled {
				t.Fatalf("separate child wait survived terminal record: %+v", call)
			}
		}
	}
	if len(live.PendingChildPauses) != 0 || len(history.pendingChild) != 0 || len(CollectPendingChildPauses(append(records, interrupted))) != 0 {
		t.Fatal("pending child records survived stop")
	}
}
