package tools

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestQuestionTool(t *testing.T) {
	result := askUserQuestion("ask-1", map[string]any{
		"questions": []any{map[string]any{"question": " 选哪个？ ", "options": []any{" A ", map[string]any{"label": "B", "description": "第二项"}}}},
	})
	if result.IsError || result.Pause["tool_call_id"] != "ask-1" {
		t.Fatalf("question result=%+v", result)
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(result.Output), &payload); err != nil || !strings.Contains(result.Output, `"question":"选哪个？"`) {
		t.Fatalf("normalized question=%s err=%v", result.Output, err)
	}
	bad := askUserQuestion("ask-2", map[string]any{"questions": []any{map[string]any{"question": "?", "options": []any{"only one"}}}})
	if !bad.IsError || !strings.Contains(bad.Output, "至少需要 2 个选项") || bad.Pause != nil {
		t.Fatalf("bad question=%+v", bad)
	}

}

func TestQuestionRepairsUnescapedQuotesInSerializedArguments(t *testing.T) {
	result := askUserQuestion("ask-1", map[string]any{
		"questions": `[{"question":"选 "A" 还是 B？","options":["A","B"]}]`,
	})
	if result.IsError || result.Pause == nil {
		t.Fatalf("question repair failed: %+v", result)
	}
	var payload struct {
		Questions []struct {
			Question string `json:"question"`
		} `json:"questions"`
	}
	if err := json.Unmarshal([]byte(result.Output), &payload); err != nil ||
		len(payload.Questions) != 1 || payload.Questions[0].Question != `选 "A" 还是 B？` {
		t.Fatalf("normalized questions=%s err=%v", result.Output, err)
	}
}
