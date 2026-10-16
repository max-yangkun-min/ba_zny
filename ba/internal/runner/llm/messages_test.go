package llm

import (
	"bytes"
	"encoding/json"
	"fmt"
	"reflect"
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

func TestNormalizeImagesKeepsOnlyProviderFieldsWithoutMutatingHistory(t *testing.T) {
	for _, resolve := range []bool{false, true} {
		for _, url := range []string{"data:image/png;base64,AAA", "https://images.example.test/one.png", "/api/sessions/s1/media/one"} {
			t.Run(fmt.Sprintf("resolve=%v/%s", resolve, url), func(t *testing.T) {
				image := map[string]any{"url": url, "detail": "high", "source_path": "report.png", "width": 640, "height": 480}
				history := []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "image_url", "image_url": image, "display": "history only"}}}}
				before, _ := json.Marshal(history)
				options := MessageOptions{SupportsVision: true}
				expectedURL := url
				if resolve {
					expectedURL = "data:image/png;base64,RESOLVED"
					options.ResolveImageURL = func(got string) (string, error) {
						if got != url {
							t.Fatalf("url=%s", got)
						}
						return expectedURL, nil
					}
				}
				prepared, err := NormalizeMessages(history, options)
				if err != nil {
					t.Fatal(err)
				}
				want := []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "image_url", "image_url": map[string]any{"url": expectedURL, "detail": "high"}}}}}
				if !reflect.DeepEqual(prepared, want) {
					t.Fatalf("provider=%+v", prepared)
				}
				part := prepared[0].(map[string]any)["content"].([]any)[0].(map[string]any)
				part["image_url"].(map[string]any)["detail"] = "low"
				after, _ := json.Marshal(history)
				if !bytes.Equal(before, after) {
					t.Fatalf("history changed: %s -> %s", before, after)
				}
			})
		}
	}
	for _, detail := range []map[string]any{{"url": "https://images.example.test/plain.png"}, {"url": "https://images.example.test/plain.png", "detail": nil}} {
		history := []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "image_url", "image_url": detail}}}}
		prepared, err := NormalizeMessages(history, MessageOptions{SupportsVision: true})
		if err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(prepared, history) {
			t.Fatalf("optional detail presence changed: %+v", prepared)
		}
	}
}

func TestToolImagePlacementPreservesBatchAndHistory(t *testing.T) {
	for _, mode := range []string{"", "user_message", "inline", "disabled"} {
		for _, vision := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s/%v", mode, vision), func(t *testing.T) {
				messages := []any{
					map[string]any{"role": "assistant", "content": "", "tool_calls": []any{map[string]any{"id": "a"}, map[string]any{"id": "b"}, map[string]any{"id": "missing"}}},
				}
				for _, id := range []string{"a", "b"} {
					messages = append(messages, map[string]any{"role": "tool", "name": "Read", "tool_call_id": id, "content": []any{
						map[string]any{"type": "text", "text": id + " first"},
						map[string]any{"type": "image_url", "image_url": map[string]any{"url": "asset:" + id, "source_path": "file"}},
						map[string]any{"type": "text", "text": id + " last"},
					}})
				}
				messages = append(messages, map[string]any{"role": "assistant", "content": "continue"})
				before, _ := json.Marshal(messages)
				resolved := 0
				options := MessageOptions{SupportsVision: vision, ToolResultImageMode: mode, ResolveImageURL: func(url string) (string, error) { resolved++; return "data:" + url, nil }}
				prepared, err := NormalizeMessages(messages, options)
				if err != nil {
					t.Fatal(err)
				}
				moved := vision && (mode == "" || mode == "user_message")
				inline := vision && mode == "inline"
				wantLength := 5
				if moved {
					wantLength++
				}
				if len(prepared) != wantLength {
					t.Fatalf("messages=%+v", prepared)
				}
				for i, id := range []string{"a", "b"} {
					message := prepared[i+1].(map[string]any)
					if message["role"] != "tool" || message["tool_call_id"] != id {
						t.Fatalf("tool pairing=%+v", prepared)
					}
					if message["name"] != nil {
						t.Fatalf("history tool name leaked: %v", message)
					}
					if inline {
						if len(message["content"].([]any)) != 3 {
							t.Fatal("inline content changed")
						}
					} else if message["content"] != id+" first\n"+id+" last" {
						t.Fatalf("tool text=%v", message)
					}
				}
				if prepared[3].(map[string]any)["tool_call_id"] != "missing" {
					t.Fatal("observation split tool batch")
				}
				if moved {
					observation := prepared[4].(map[string]any)
					parts := observation["content"].([]any)
					if observation["role"] != "user" || len(parts) != 3 || !strings.Contains(parts[0].(map[string]any)["text"].(string), "不是用户的新请求") {
						t.Fatalf("observation=%+v", observation)
					}
					for i, id := range []string{"a", "b"} {
						if parts[i+1].(map[string]any)["image_url"].(map[string]any)["url"] != "data:asset:"+id {
							t.Fatal("image ordering changed")
						}
					}
				}
				if (vision && mode != "disabled") != (resolved == 2) {
					t.Fatalf("image resolutions=%d", resolved)
				}
				after, _ := json.Marshal(messages)
				if !bytes.Equal(before, after) {
					t.Fatal("durable history mutated")
				}
				var reloaded []any
				if err := json.Unmarshal(before, &reloaded); err != nil {
					t.Fatal(err)
				}
				again, err := NormalizeMessages(reloaded, options)
				if err != nil || !reflect.DeepEqual(prepared, again) {
					t.Fatalf("history reload differs: %v", err)
				}
			})
		}
	}
}

func TestLateToolResultReplacesPendingPairAndMergesSteers(t *testing.T) {
	input := []any{
		map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{"id": "slow", "type": "function", "function": map[string]any{"name": "Work", "arguments": "{}"}}}},
		map[string]any{"role": "tool", "tool_call_id": "slow", "content": `{"_tool_pending":true}`, "_tool_pending": true},
		map[string]any{"role": "user", "content": "first"},
		map[string]any{"role": "user", "content": "second"},
		map[string]any{"role": "tool", "tool_call_id": "slow", "content": `{"_tool_pending":true,"actual":42}`},
	}
	before, _ := json.Marshal(input)
	got, err := NormalizeMessages(input, MessageOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 3 || got[1].(map[string]any)["content"] != `{"_tool_pending":true,"actual":42}` || got[2].(map[string]any)["content"] != "first\n\nsecond" {
		t.Fatalf("invalid late result sequence: %v", got)
	}
	after, _ := json.Marshal(input)
	if !bytes.Equal(before, after) {
		t.Fatal("normalization changed durable input")
	}
}
