package llm

import (
	"bytes"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
)

func retainedText(value string) map[string]any { return map[string]any{"type": "text", "text": value} }
func retainedImage(value string) map[string]any {
	return map[string]any{"type": "image_url", "image_url": map[string]any{"url": value, "detail": "high"}}
}
func retainedCall(id string) map[string]any {
	return map[string]any{"id": id, "type": "function", "function": map[string]any{"name": "Read", "arguments": "{}"}}
}
func retainedAssistant(ids ...string) map[string]any {
	calls := make([]any, 0, len(ids))
	for _, id := range ids {
		calls = append(calls, retainedCall(id))
	}
	return map[string]any{"role": "assistant", "content": "", "tool_calls": calls, "_reasoning": "preserved reasoning"}
}
func retainedResult(id, content string) map[string]any {
	return map[string]any{"role": "tool", "tool_call_id": id, "content": content}
}
func retainedUser(content any) map[string]any {
	return map[string]any{"role": "user", "content": content}
}

func TestNormalizeRetainedUserGroups(t *testing.T) {
	for _, tc := range []struct {
		name     string
		contents []any
		want     any
	}{
		{"text", []any{"context one", "context two", "request"}, "context one\n\ncontext two\n\nrequest"},
		{"empty", []any{nil, "", "request", "", nil}, "request"},
		{"null_only", []any{nil}, ""},
		{"empty_list_only", []any{[]any{}}, []any{}},
		{"empty_list_before_image", []any{[]any{}, []any{retainedImage("image.png")}}, []any{retainedImage("image.png")}},
		{"empty_list_after_image", []any{[]any{retainedImage("image.png")}, []any{}}, []any{retainedImage("image.png")}},
		{"empty_only", []any{nil, ""}, ""},
		{"mixed", []any{"context", []any{retainedImage("context.png"), retainedText("middle")}, []any{retainedImage("request.png")}, "request"}, []any{retainedText("context"), retainedImage("context.png"), retainedText("middle"), retainedImage("request.png"), retainedText("request")}},
		{"null_mixed", []any{nil, []any{retainedImage("image.png")}, nil}, []any{retainedText(""), retainedImage("image.png"), retainedText("")}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			messages := []any{map[string]any{"role": "system", "content": "system"}}
			for _, content := range tc.contents {
				messages = append(messages, retainedUser(content))
			}
			messages = append(messages, map[string]any{"role": "assistant", "content": "answer"}, retainedUser("next"))
			before, _ := json.Marshal(messages)
			got, err := NormalizeMessages(messages, MessageOptions{SupportsVision: true})
			if err != nil {
				t.Fatal(err)
			}
			if len(got) != 4 || !reflect.DeepEqual(got[1].(map[string]any)["content"], tc.want) || got[3].(map[string]any)["content"] != "next" {
				t.Fatalf("messages=%#v", got)
			}
			after, _ := json.Marshal(messages)
			if !bytes.Equal(before, after) {
				t.Fatal("input mutated")
			}
		})
	}
	input := []any{map[string]any{"role": "user", "content": "display only", "_runtime_content": "runtime context"}, retainedUser("request")}
	got, err := NormalizeMessages(input, MessageOptions{})
	if err != nil || len(got) != 1 || got[0].(map[string]any)["content"] != "runtime context\n\nrequest" {
		t.Fatalf("runtime content=%v, err=%v", got, err)
	}
}

func TestNormalizeRetainedToolIDs(t *testing.T) {
	for _, shape := range []string{"any", "maps", "typed"} {
		t.Run(shape, func(t *testing.T) {
			assistant := retainedAssistant("repeat", "repeat", "repeat")
			switch shape {
			case "maps":
				assistant["tool_calls"] = []map[string]any{retainedCall("repeat"), retainedCall("repeat"), retainedCall("repeat")}
			case "typed":
				var calls []ToolCall
				encoded, _ := json.Marshal(assistant["tool_calls"])
				if err := json.Unmarshal(encoded, &calls); err != nil {
					t.Fatal(err)
				}
				assistant["tool_calls"] = calls
			}
			input := []any{assistant, retainedResult("repeat", "FIRST"), retainedResult("repeat", "SECOND"), retainedResult("orphan", "DROP"), retainedUser("continue"), retainedAssistant("repeat", "repeat_1", "repeat_2"), retainedResult("repeat", "LATER"), retainedResult("repeat_1", "FUTURE_ONE"), retainedResult("repeat_2", "FUTURE_TWO")}
			before, _ := json.Marshal(input)
			options := MessageOptions{ReplayReasoning: true, ReasoningContent: true}
			got, err := NormalizeMessages(input, options)
			if err != nil {
				t.Fatal(err)
			}
			ids := toolCallIDs(got[0].(map[string]any)["tool_calls"])
			if !reflect.DeepEqual(ids, []string{"repeat", "repeat_3", "repeat_4"}) {
				t.Fatalf("reserved future IDs stolen: %v", ids)
			}
			later := got[5].(map[string]any)
			if !reflect.DeepEqual(toolCallIDs(later["tool_calls"]), []string{"repeat_0", "repeat_1", "repeat_2"}) {
				t.Fatalf("later IDs=%v", later["tool_calls"])
			}
			wantResults := []string{"FIRST", "SECOND", "", "LATER", "FUTURE_ONE", "FUTURE_TWO"}
			resultIndex := 0
			for _, raw := range got {
				message := raw.(map[string]any)
				if message["role"] == "assistant" && message["reasoning_content"] != "preserved reasoning" {
					t.Fatalf("reasoning lost: %v", message)
				}
				if message["role"] != "tool" {
					continue
				}
				if wantResults[resultIndex] == "" {
					if message["tool_call_id"] != "repeat_4" || !strings.Contains(message["content"].(string), "没有返回结果") {
						t.Fatalf("missing duplicate result=%v", message)
					}
				} else if message["content"] != wantResults[resultIndex] {
					t.Fatalf("result %d=%v", resultIndex, message)
				}
				resultIndex++
			}
			if resultIndex != len(wantResults) {
				t.Fatalf("results=%d", resultIndex)
			}
			after, _ := json.Marshal(input)
			if !bytes.Equal(before, after) {
				t.Fatal("input mutated")
			}
			again, err := NormalizeMessages(input, options)
			if err != nil || !reflect.DeepEqual(got, again) {
				t.Fatalf("nondeterministic repair: %v", err)
			}
			var reloaded []any
			if err := json.Unmarshal(before, &reloaded); err != nil {
				t.Fatal(err)
			}
			replayed, err := NormalizeMessages(reloaded, options)
			wire, _ := json.Marshal(got)
			replayWire, _ := json.Marshal(replayed)
			var wireValue, replayValue any
			if err := json.Unmarshal(wire, &wireValue); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(replayWire, &replayValue); err != nil {
				t.Fatal(err)
			}
			if err != nil || !reflect.DeepEqual(wireValue, replayValue) {
				t.Fatalf("reload changed repair: %v", err)
			}
		})
	}
}

func TestNormalizeRetainedMissingResultDoesNotTakeLaterResult(t *testing.T) {
	input := []any{retainedAssistant("repeat"), retainedUser("new turn"), retainedResult("repeat", "ORPHAN"), retainedAssistant("repeat"), retainedResult("repeat", "REAL"), retainedResult("repeat", "EXTRA")}
	got, err := NormalizeMessages(input, MessageOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 5 || !strings.Contains(got[1].(map[string]any)["content"].(string), "没有返回结果") || got[4].(map[string]any)["content"] != "REAL" || got[4].(map[string]any)["tool_call_id"] != "repeat_0" {
		t.Fatalf("messages=%v", got)
	}
}

func TestNormalizeRetainedUniqueCallsUnchanged(t *testing.T) {
	typed := []ToolCall{{ID: "a", Type: "function"}, {ID: "b", Type: "function"}}
	for i := range typed {
		typed[i].Function.Name = "Read"
		typed[i].Function.Arguments = "{}"
	}
	for _, calls := range []any{[]any{retainedCall("a"), retainedCall("b")}, []map[string]any{retainedCall("a"), retainedCall("b")}, typed} {
		input := []any{map[string]any{"role": "assistant", "content": "", "tool_calls": calls}, retainedResult("a", "one"), retainedResult("b", "two")}
		got, err := NormalizeMessages(input, MessageOptions{})
		if err != nil || !reflect.DeepEqual(got, input) {
			t.Fatalf("valid history changed: %v, %v", got, err)
		}
	}
}

func TestNormalizeRetainedToolImagesAndUserContext(t *testing.T) {
	input := []any{retainedAssistant("repeat", "repeat", "missing"), map[string]any{"role": "tool", "tool_call_id": "repeat", "content": []any{retainedText("FIRST"), retainedImage("first.png")}}, map[string]any{"role": "tool", "tool_call_id": "repeat", "content": []any{retainedImage("second.png"), retainedText("SECOND")}}, retainedUser("context"), retainedUser([]any{retainedImage("user.png"), retainedText("request")})}
	before, _ := json.Marshal(input)
	got, err := NormalizeMessages(input, MessageOptions{SupportsVision: true, ToolResultImageMode: "user_message", ResolveImageURL: func(url string) (string, error) { return "resolved:" + url, nil }})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 5 {
		t.Fatalf("messages=%v", got)
	}
	for i, id := range []string{"repeat", "repeat_1", "missing"} {
		message := got[i+1].(map[string]any)
		if message["role"] != "tool" || message["tool_call_id"] != id {
			t.Fatalf("tool batch split=%v", got)
		}
	}
	parts := got[4].(map[string]any)["content"].([]any)
	if len(parts) != 6 || !strings.Contains(parts[0].(map[string]any)["text"].(string), "不是用户的新请求") || parts[3].(map[string]any)["text"] != "context" || parts[5].(map[string]any)["text"] != "request" {
		t.Fatalf("merged observation=%v", parts)
	}
	for i, expected := range map[int]string{1: "resolved:first.png", 2: "resolved:second.png", 4: "resolved:user.png"} {
		if parts[i].(map[string]any)["image_url"].(map[string]any)["url"] != expected {
			t.Fatalf("image order=%v", parts)
		}
	}
	after, _ := json.Marshal(input)
	if !bytes.Equal(before, after) {
		t.Fatal("input mutated")
	}
}

func TestNormalizeRetainedErrorDoesNotMutateHistory(t *testing.T) {
	for _, failure := range []any{map[string]any{"role": "invalid"}, 42, retainedUser([]any{retainedImage("broken.png")})} {
		input := []any{retainedAssistant("repeat", "repeat"), retainedResult("repeat", "one"), retainedResult("repeat", "two"), failure}
		before, _ := json.Marshal(input)
		_, err := NormalizeMessages(input, MessageOptions{SupportsVision: true, ResolveImageURL: func(string) (string, error) { return "", errors.New("cannot resolve image") }})
		if err == nil {
			t.Fatal("expected error")
		}
		after, _ := json.Marshal(input)
		if !bytes.Equal(before, after) {
			t.Fatal("error path mutated input")
		}
	}
}

func TestNormalizeRetainedResultsKeepArrivalOrder(t *testing.T) {
	input := []any{retainedAssistant("repeat", "other", "repeat"), retainedResult("other", "OTHER_FIRST"), retainedResult("repeat", "FIRST_REPEAT"), retainedResult("repeat", "SECOND_REPEAT"), retainedResult("repeat", "EXTRA")}
	got, err := NormalizeMessages(input, MessageOptions{})
	if err != nil {
		t.Fatal(err)
	}
	want := []any{retainedResult("other", "OTHER_FIRST"), retainedResult("repeat", "FIRST_REPEAT"), retainedResult("repeat_2", "SECOND_REPEAT")}
	if len(got) != 4 || !reflect.DeepEqual(got[1:], want) {
		t.Fatalf("arrival order or occurrence pairing changed: %v", got)
	}
}
