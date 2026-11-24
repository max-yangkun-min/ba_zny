package projections

import (
	"encoding/json"
	"strings"
	"testing"
)

func BenchmarkMarshalTurnProjection(b *testing.B) {
	firstToken, savedRatio := 120.0, 0.25
	turn := TurnProjection{
		ID: "assistant-1", LoopID: "root", Role: RoleAssistant, Status: StatusCompleted,
		FirstTokenDeliveryMS: &firstToken, SavedRatio: &savedRatio,
		Usage: map[string]any{"input_tokens": 1234, "cost": 1.0},
		Blocks: []ContentBlock{
			{Type: ContentThinking, Content: strings.Repeat("分析结果 ", 160)},
			{Type: ContentText, Content: strings.Repeat("输出 <>& ", 160)},
			{Type: ContentToolBridge, Content: map[string]any{"payload": []any{"file", 1.0}}},
		},
		ToolCalls: []ToolCallProjection{{
			ID: "call-1", ToolName: "Bash", Status: ToolDone,
			Result:   map[string]any{"output": strings.Repeat("file.json\n", 400), "duration": 1.0},
			Evidence: map[string]any{"status": "completed"},
		}},
		PostChatFollowup: &PostChatFollowup{Suggestions: []string{"Summarize results"}},
	}
	b.ReportAllocs()
	for b.Loop() {
		if _, err := json.Marshal(turn); err != nil {
			b.Fatal(err)
		}
	}
}
