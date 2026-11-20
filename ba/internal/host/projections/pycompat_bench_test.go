package projections

import (
	"encoding/json"
	"testing"
)

func BenchmarkProjectionFormat(b *testing.B) {
	entries := []map[string]any{{"id": "user-1", "kind": "message", "loop_name": "root", "message": map[string]any{"role": "user", "content": "分析结果"}}, {"id": "assistant-1", "kind": "message", "loop_name": "root", "message": map[string]any{"role": "assistant", "content": "结果", "usage": map[string]any{"tokens": 1234.0}, "tool_calls": []any{map[string]any{"id": "call-1", "function": map[string]any{"name": "Bash", "arguments": `{"cmd":"ls"}`}}}}}, {"id": "tool-1", "kind": "message", "loop_name": "root", "message": map[string]any{"role": "tool", "tool_call_id": "call-1", "content": `{"output":"<>&中文", "value":1234567.5}`}}}
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		turns, err := NewBuilder(BuilderOptions{}).ProjectHistory(HistoryInput{Entries: entries})
		if err != nil {
			b.Fatal(err)
		}
		if _, err = json.Marshal(turns); err != nil {
			b.Fatal(err)
		}
	}
}
