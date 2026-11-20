package projections

import (
	"reflect"
	"testing"
)

func TestEvidenceMatchesLiveHistoryAndReplay(t *testing.T) {
	evidence := []any{map[string]any{"n": 1, "tool_call_id": "call", "id": "same", "text": "old paragraph", "digest": "old-package", "loop": "root"}}
	for _, content := range []string{"ok", `{"error":0.25}`, `{"result":{"error":"预测误差"}}`} {
		for _, toolName := range []string{"plugin_run", "lazy_tool_run", "code_mode_run"} {
			for _, failed := range []bool{false, true} {
				history := NewBuilder(BuilderOptions{})
				turns, err := history.buildTurnsFromEntries([]map[string]any{
					{"kind": "message", "id": "assistant", "loop_name": "root", "message": map[string]any{"role": "assistant", "content": "", "tool_calls": []any{map[string]any{"id": "call", "type": "function", "function": map[string]any{"name": toolName, "arguments": "{}"}}}}},
					{"kind": "message", "id": "result", "loop_name": "root", "message": map[string]any{"role": "tool", "tool_call_id": "call", "content": content, "_evidence": evidence, "_error": failed}},
				})
				if err != nil || len(turns) != 1 || len(turns[0].ToolCalls) != 1 {
					t.Fatalf("history=%v err=%v", turns, err)
				}
				if !reflect.DeepEqual(turns[0].ToolCalls[0].Evidence, evidence) {
					t.Fatal("confirmed snapshot lost")
				}
				want := ToolDone
				if failed {
					want = ToolError
				}
				if turns[0].ToolCalls[0].Status != want {
					t.Fatal("evidence changed the failed result status")
				}
			}
		}
	}
}
