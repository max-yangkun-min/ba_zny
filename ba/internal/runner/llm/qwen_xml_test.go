package llm

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
)

func TestQwenInlineXMLProviderRepairBoundaries(t *testing.T) {
	xml := `<tool_call><function=Write><parameter=content>{"name":"demo"}</parameter><parameter=env>{"COUNT":2}</parameter><parameter=tags>["one","two"]</parameter></function></tool_call>`
	for _, tc := range []struct {
		name, model, content, reasoning string
		native                          bool
		wantCalls                       int
	}{
		{"content", "vendor/QWEN3.5-fast", " before " + xml + " after ", "thinking", false, 1},
		{"reasoning", "qwen3.5", "answer", xml, false, 1},
		{"other-model", "other", xml, "", false, 0},
		{"other-qwen", "qwen3", xml, "", false, 0},
		{"native-wins", "qwen3.5", xml, "", true, 1},
		{"invalid-xml", "qwen3.5", strings.Replace(xml, "</function>", "", 1), "", false, 0},
		{"no-parameters", "qwen3.5", "<tool_call><function=Write>unparsed</function></tool_call>", "", false, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				delta := map[string]any{"content": tc.content, "reasoning_content": tc.reasoning}
				if tc.native {
					delta["tool_calls"] = []any{map[string]any{"index": 0, "id": "native", "function": map[string]any{"name": "Bash", "arguments": `{}`}}}
				}
				payload, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"delta": delta}}})
				fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", payload)
			}))
			defer server.Close()
			message, err := New().Complete(context.Background(), Request{URL: server.URL, Model: tc.model}, nil)
			if err != nil || len(message.ToolCalls) != tc.wantCalls {
				t.Fatalf("message=%+v error=%v", message, err)
			}
			if tc.native {
				if message.ToolCalls[0].ID != "native" || message.Content != xml {
					t.Fatalf("native calls changed: %+v", message)
				}
				return
			}
			if tc.wantCalls == 0 {
				if message.Content != tc.content || message.Reasoning != tc.reasoning {
					t.Fatalf("non-applicable patch changed output: %+v", message)
				}
				return
			}
			call := message.ToolCalls[0]
			var arguments map[string]any
			if err := json.Unmarshal([]byte(call.Function.Arguments), &arguments); err != nil {
				t.Fatal(err)
			}
			if call.Function.Name != "Write" || arguments["content"] != `{"name":"demo"}` || arguments["env"].(map[string]any)["COUNT"] != float64(2) || !reflect.DeepEqual(arguments["tags"], []any{"one", "two"}) {
				t.Fatalf("parameter types changed: %v", arguments)
			}
			if !reflect.DeepEqual(patchQwen35InlineTools(message, tc.model, nil), message) {
				t.Fatal("patch is not idempotent")
			}
			if tc.name == "content" {
				if message.Content != "before  after" || message.Reasoning != "thinking" || len(message.Blocks) != 4 || message.Blocks[0]["type"] != "thinking" || message.Blocks[1]["text"] != "before " || message.Blocks[2]["id"] != call.ID || message.Blocks[3]["text"] != " after" {
					t.Fatalf("ordered blocks lost: %+v", message)
				}
			} else if message.Content != "answer" || message.Reasoning != xml || message.Blocks[len(message.Blocks)-1]["id"] != call.ID {
				t.Fatalf("reasoning repair changed source or lost tool block: %+v", message)
			}
		})
	}
}
