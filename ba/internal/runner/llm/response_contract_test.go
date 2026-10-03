package llm

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
)

func TestResponseReasoningFieldsMatchPythonOrder(t *testing.T) {
	for _, streaming := range []bool{true, false} {
		for _, tc := range []struct {
			name   string
			fields map[string]any
			want   string
		}{
			{"reasoning_text", map[string]any{"reasoning_text": "supported"}, "supported"},
			{"reasoning_wins", map[string]any{"reasoning": "first", "reasoning_content": "second", "reasoning_text": "third", "thinking": "fourth"}, "first"},
			{"content_wins", map[string]any{"reasoning": "", "reasoning_content": "second", "reasoning_text": "third", "thinking": "fourth"}, "second"},
			{"text_wins", map[string]any{"reasoning_text": "third", "thinking": "fourth"}, "third"},
			{"thinking", map[string]any{"thinking": "fourth"}, "fourth"},
		} {
			t.Run(fmt.Sprintf("%s/stream=%t", tc.name, streaming), func(t *testing.T) {
				details := []any{map[string]any{"type": "reasoning.encrypted", "data": "opaque", "signature": "signed", "unknown": "kept"}}
				endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					message := map[string]any{"content": "answer", "reasoning_details": details}
					for k, v := range tc.fields {
						message[k] = v
					}
					key := "message"
					if streaming {
						key = "delta"
					}
					raw, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{key: message, "finish_reason": "stop"}}})
					if streaming {
						fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", raw)
					} else {
						fmt.Fprint(w, string(raw))
					}
				}))
				defer endpoint.Close()
				var events []DeltaEvent
				message, err := New().Complete(context.Background(), Request{URL: endpoint.URL, Model: "m", ExtraBody: map[string]any{"stream": streaming}}, func(event DeltaEvent) { events = append(events, event) })
				if err != nil || message.Reasoning != tc.want || len(events) != 2 || events[0].Type != "llm:thinking:delta" || events[0].Content != tc.want {
					t.Fatalf("message=%+v events=%+v err=%v", message, events, err)
				}
				if message.ReasoningDetails[0]["signature"] != "signed" || message.Blocks[0]["thinking"] != tc.want {
					t.Fatalf("metadata=%+v", message)
				}
				raw, _ := json.Marshal(message)
				var history map[string]any
				_ = json.Unmarshal(raw, &history)
				replay, err := NormalizeMessages([]any{history}, MessageOptions{ReplayReasoning: true, ReasoningContent: true})
				if err != nil || replay[0].(map[string]any)["reasoning_content"] != tc.want {
					t.Fatalf("reasoning replay=%v err=%v", replay, err)
				}
			})
		}
	}
}

func TestResponseToolIDsStayUniqueAndStableAcrossFragments(t *testing.T) {
	for _, streaming := range []bool{true, false} {
		t.Run(fmt.Sprint(streaming), func(t *testing.T) {
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls := []map[string]any{}
				for index, id := range []string{"unique", "duplicate", "duplicate", "previous"} {
					calls = append(calls, map[string]any{"index": index, "id": id, "type": "function", "function": map[string]any{"name": "Read", "arguments": "{}"}})
				}
				if streaming {
					for _, call := range calls {
						fn := call["function"].(map[string]any)
						fn["arguments"] = "{"
						raw, _ := json.Marshal(map[string]any{"tool_calls": []any{call}})
						fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":%s}]}\n\n", raw)
						// Repeating the provider's original id in a later delta must not undo
						// its repaired identity or emit a second created event.
						fn["arguments"] = "}"
						raw, _ = json.Marshal(map[string]any{"tool_calls": []any{call}})
						fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":%s}]}\n\n", raw)
					}
					fmt.Fprint(w, "data: [DONE]\n\n")
				} else {
					raw, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"message": map[string]any{"tool_calls": calls}, "finish_reason": "tool_calls"}}})
					fmt.Fprint(w, string(raw))
				}
			}))
			defer endpoint.Close()
			prior := map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{"id": "previous"}}}
			before, _ := json.Marshal(prior)
			var events []DeltaEvent
			message, err := New().Complete(context.Background(), Request{URL: endpoint.URL, Model: "m", Messages: []any{prior}, ExtraBody: map[string]any{"stream": streaming}}, func(event DeltaEvent) { events = append(events, event) })
			if err != nil {
				t.Fatal(err)
			}
			seen := map[string]bool{"previous": true}
			created := []string{}
			args := map[string]string{}
			for _, event := range events {
				if event.Type == "llm:tool_call:created" {
					created = append(created, event.ID)
				}
				if event.Type == "llm:tool_call:arguments:delta" {
					args[event.ID] += event.ArgumentsDelta
				}
			}
			for index, call := range message.ToolCalls {
				if seen[call.ID] || call.ID == "" {
					t.Fatalf("duplicate response identity: %+v", message.ToolCalls)
				}
				seen[call.ID] = true
				if created[index] != call.ID || args[call.ID] != "{}" || message.Blocks[index]["id"] != call.ID {
					t.Fatalf("live/history mismatch: %+v %+v", message, events)
				}
			}
			if len(message.ToolCalls) != 4 || message.ToolCalls[0].ID != "unique" || message.ToolCalls[1].ID != "duplicate" {
				t.Fatalf("unique original IDs changed: %+v", message.ToolCalls)
			}
			after, _ := json.Marshal(prior)
			if !reflect.DeepEqual(before, after) {
				t.Fatal("input history changed")
			}
		})
	}
}

func TestResponseRetryDoesNotReserveDiscardedIDs(t *testing.T) {
	attempts := 0
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempts++
		fmt.Fprint(w, `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"repeat","function":{"name":"Read","arguments":"{}"}},{"index":1,"id":"repeat","function":{"name":"Read","arguments":"{}"}}]}}]}`+"\n\n")
		if attempts > 1 {
			fmt.Fprint(w, "data: [DONE]\n\n")
		}
	}))
	defer endpoint.Close()
	var live []string
	resets := 0
	message, err := New().Complete(context.Background(), Request{URL: endpoint.URL, Model: "m"}, func(event DeltaEvent) {
		if event.Reset {
			live = nil
			resets++
		}
		if event.Type == "llm:tool_call:created" {
			live = append(live, event.ID)
		}
	})
	if err != nil || attempts != 2 || resets != 1 || len(message.ToolCalls) != 2 || message.ToolCalls[0].ID != "repeat" || message.ToolCalls[1].ID == "repeat" {
		t.Fatalf("message=%+v attempts=%d resets=%d err=%v", message, attempts, resets, err)
	}
	if !reflect.DeepEqual(live, []string{message.ToolCalls[0].ID, message.ToolCalls[1].ID}) {
		t.Fatalf("UI IDs=%v", live)
	}
}

func TestResponseQwenGeneratedIDsAvoidPriorConversation(t *testing.T) {
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, _ := json.Marshal(map[string]any{"content": "<tool_call><function=Read><parameter=file_path>a.txt</parameter></function></tool_call>"})
		fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":%s}]}\n\ndata: [DONE]\n\n", data)
	}))
	defer endpoint.Close()
	request := Request{URL: endpoint.URL, Model: "qwen3.5"}
	first, err := New().Complete(context.Background(), request, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(first.ToolCalls) != 1 {
		t.Fatal(first)
	}
	request.Messages = []any{map[string]any{"role": "assistant", "tool_calls": first.ToolCalls}}
	second, err := New().Complete(context.Background(), request, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(second.ToolCalls) != 1 || first.ToolCalls[0].ID == second.ToolCalls[0].ID || second.Blocks[0]["id"] != second.ToolCalls[0].ID {
		t.Fatalf("first=%+v second=%+v", first, second)
	}
}
