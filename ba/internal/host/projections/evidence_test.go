package projections

import (
	"reflect"
	"testing"
	"time"
)

func TestEvidenceMatchesLiveHistoryAndReplay(t *testing.T) {
	evidence := []any{map[string]any{"n": 1, "tool_call_id": "call", "id": "same", "text": "old paragraph", "digest": "old-package", "loop": "root"}}
	for _, toolName := range []string{"plugin_run", "lazy_tool_run", "code_mode_run"} {
		for _, failed := range []bool{false, true} {
			history := NewBuilder(BuilderOptions{})
			turns, err := history.buildTurnsFromEntries([]map[string]any{
				{"kind": "message", "id": "assistant", "loop_name": "root", "message": map[string]any{"role": "assistant", "content": "", "tool_calls": []any{map[string]any{"id": "call", "type": "function", "function": map[string]any{"name": toolName, "arguments": "{}"}}}}},
				{"kind": "message", "id": "result", "loop_name": "root", "message": map[string]any{"role": "tool", "tool_call_id": "call", "content": "ok", "_evidence": evidence, "_error": failed}},
			})
			if err != nil || len(turns) != 1 || len(turns[0].ToolCalls) != 1 {
				t.Fatalf("history=%v err=%v", turns, err)
			}
			live := NewBuilder(BuilderOptions{})
			now := time.Now()
			live.OnEvent(testEvent("loop:turn", now, map[string]any{"turn_id": "assistant", "loop_name": "root"}))
			live.OnEvent(testEvent("llm:tool_call:created", now, map[string]any{"id": "call", "function": map[string]any{"name": toolName, "arguments": "{}"}}))
			turn := live.OnEvent(testEvent("tool:result:done", now, map[string]any{"tool_call_id": "call", "content": "ok", "evidence": evidence, "is_error": failed})).(TurnProjection)
			if !reflect.DeepEqual(turn.ToolCalls[0].Evidence, turns[0].ToolCalls[0].Evidence) {
				t.Fatalf("live/replay/history differ: %v %v", turn.ToolCalls, turns[0].ToolCalls)
			}
			if !reflect.DeepEqual(turn.ToolCalls[0].Evidence, evidence) {
				t.Fatal("confirmed snapshot lost")
			}
			if failed && turn.ToolCalls[0].Status != ToolError {
				t.Fatal("evidence changed the failed result status")
			}
		}
	}
}
