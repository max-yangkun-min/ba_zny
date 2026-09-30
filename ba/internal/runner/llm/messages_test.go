package llm

import (
	"strings"
	"testing"
)

func TestNormalizeMessagesCleansImagesAndRepairsToolCalls(t *testing.T) {
	messages := []any{
		map[string]any{"role": "user", "content": []any{
			map[string]any{"type": "text", "text": "look"},
			map[string]any{"type": "image_url", "image_url": map[string]any{"url": "/api/sessions/s1/media/one"}},
		}, "_display_content": "UI only"},
		map[string]any{"role": "assistant", "content": "", "_reasoning": "private", "_duration_ms": 42,
			"tool_calls": []any{map[string]any{"id": "a"}, map[string]any{"id": "b"}}},
		map[string]any{"role": "tool", "tool_call_id": "a", "content": "done", "_error": true},
		map[string]any{"role": "tool", "tool_call_id": "orphan", "content": "skip"},
	}
	without, err := NormalizeMessages(messages, MessageOptions{ReplayReasoning: true, ReasoningContent: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(without) != 4 {
		t.Fatalf("normalized=%+v", without)
	}
	user := without[0].(map[string]any)
	parts := user["content"].([]any)
	if len(parts) != 2 || parts[1].(map[string]any)["type"] != "text" || !strings.Contains(parts[1].(map[string]any)["text"].(string), "当前模型不支持图片输入") || user["_display_content"] != nil {
		t.Fatalf("image leaked to nonvision provider: %+v", user)
	}
	assistant := without[1].(map[string]any)
	if assistant["reasoning_content"] != "private" || assistant["_reasoning"] != nil || assistant["_duration_ms"] != nil {
		t.Fatalf("assistant metadata leaked: %+v", assistant)
	}
	if without[3].(map[string]any)["tool_call_id"] != "b" || !strings.Contains(without[3].(map[string]any)["content"].(string), "没有返回结果") {
		t.Fatalf("missing tool repair: %+v", without[3])
	}
	withVision, err := NormalizeMessages(messages[:1], MessageOptions{SupportsVision: true, ResolveImageURL: func(url string) (string, error) {
		if url != "/api/sessions/s1/media/one" {
			t.Fatalf("image URL=%q", url)
		}
		return "data:image/png;base64,abc", nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	parts = withVision[0].(map[string]any)["content"].([]any)
	if len(parts) != 2 || parts[1].(map[string]any)["image_url"].(map[string]any)["url"] != "data:image/png;base64,abc" {
		t.Fatalf("vision image not resolved: %+v", parts)
	}
}
