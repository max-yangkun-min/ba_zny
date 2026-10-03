package llm

import (
	"bytes"
	"encoding/json"
	"math"
	"reflect"
	"testing"
)

func parityJSON(t *testing.T, value any) []byte {
	t.Helper()
	b, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestRequestParityArguments(t *testing.T) {
	for _, shape := range []string{"any", "maps", "typed"} {
		for _, tc := range []struct {
			name string
			args any
			want string
		}{
			{"object", map[string]any{"path": "文档<&>", "count": float64(2)}, "object"},
			{"array", []any{}, "{}"}, {"number", float64(42), "{}"}, {"boolean", true, "{}"},
			{"missing", nil, "{}"}, {"empty", "", "{}"}, {"partial", `{"path":`, "partial"},
			{"valid", ` { "path": "a" } `, ` { "path": "a" } `}, {"valid_scalar", "null", "null"},
		} {
			if shape == "typed" && (tc.name == "object" || tc.name == "missing" || tc.name == "array" || tc.name == "number" || tc.name == "boolean") {
				continue
			}
			t.Run(shape+"/"+tc.name, func(t *testing.T) {
				function := map[string]any{"name": "Read", "arguments": tc.args}
				if tc.name == "missing" {
					delete(function, "arguments")
				}
				call := map[string]any{"id": "call", "type": "function", "display_name": "Read file", "function": function}
				var calls any = []any{call}
				if shape == "maps" {
					calls = []map[string]any{call}
				}
				if shape == "typed" {
					var typed []ToolCall
					if err := json.Unmarshal(parityJSON(t, []any{call}), &typed); err != nil {
						t.Fatal(err)
					}
					calls = typed
				}
				input := []any{map[string]any{"role": "assistant", "tool_calls": calls}}
				before := parityJSON(t, input)
				got, err := NormalizeMessages(input, MessageOptions{})
				if err != nil {
					t.Fatal(err)
				}
				if !bytes.Equal(before, parityJSON(t, input)) {
					t.Fatal("input mutated")
				}
				var wire []map[string]any
				if err := json.Unmarshal(parityJSON(t, got), &wire); err != nil {
					t.Fatal(err)
				}
				if wire[0]["content"] != "" {
					t.Fatalf("content = %#v", wire[0]["content"])
				}
				outputCall := wire[0]["tool_calls"].([]any)[0].(map[string]any)
				if _, present := outputCall["display_name"]; present {
					t.Fatal("display metadata leaked")
				}
				args := outputCall["function"].(map[string]any)["arguments"].(string)
				switch tc.want {
				case "object":
					var decoded any
					if err := json.Unmarshal([]byte(args), &decoded); err != nil {
						t.Fatal(err)
					}
					if !reflect.DeepEqual(decoded, tc.args) {
						t.Fatalf("object changed: %s", args)
					}
				case "partial":
					var decoded map[string]any
					if err := json.Unmarshal([]byte(args), &decoded); err != nil {
						t.Fatal(err)
					}
					if decoded["original_malformed_arguments"] != tc.args || decoded["error"] == "" {
						t.Fatalf("partial lost: %s", args)
					}
				default:
					if args != tc.want {
						t.Fatalf("arguments=%q want %q", args, tc.want)
					}
				}
				again, err := NormalizeMessages(got, MessageOptions{})
				if err != nil || !reflect.DeepEqual(got, again) {
					t.Fatalf("not idempotent: %v", err)
				}
			})
		}
	}
}

func TestRequestParityContentAndType(t *testing.T) {
	for _, role := range []string{"system", "developer", "user", "assistant", "tool"} {
		for _, present := range []bool{false, true} {
			t.Run(role+map[bool]string{false: "_absent", true: "_null"}[present], func(t *testing.T) {
				msg := map[string]any{"role": role}
				if present {
					msg["content"] = nil
				}
				got, err := normalizeMessage(msg, MessageOptions{})
				if err != nil {
					t.Fatal(err)
				}
				if got["content"] != "" {
					t.Fatalf("content=%#v", got["content"])
				}
				if _, ok := msg["content"]; ok != present {
					t.Fatal("content added to history")
				}
			})
		}
	}
	for _, kind := range []string{"absent", "null", "custom"} {
		t.Run(kind, func(t *testing.T) {
			call := map[string]any{"id": "call", "function": map[string]any{"name": "Read", "arguments": "{}"}}
			if kind == "null" {
				call["type"] = nil
			}
			if kind == "custom" {
				call["type"] = "custom"
			}
			got, err := NormalizeMessages([]any{map[string]any{"role": "assistant", "tool_calls": []any{call}}}, MessageOptions{})
			if err != nil {
				t.Fatal(err)
			}
			out := got[0].(map[string]any)["tool_calls"].([]any)[0].(map[string]any)
			want := call["type"]
			if kind == "absent" {
				want = "function"
			}
			if out["type"] != want {
				t.Fatalf("type=%v want %v", out["type"], want)
			}
		})
	}
}

func TestRequestParityArgumentEncodingErrorIsImmutable(t *testing.T) {
	args := map[string]any{"invalid": math.NaN()}
	function := map[string]any{"name": "Read", "arguments": args}
	call := map[string]any{"id": "call", "display_name": "Label", "function": function}
	input := []any{map[string]any{"role": "assistant", "tool_calls": []any{call}}}
	got, err := NormalizeMessages(input, MessageOptions{})
	if err == nil || got != nil {
		t.Fatalf("got=%v err=%v", got, err)
	}
	if call["display_name"] != "Label" || !math.IsNaN(function["arguments"].(map[string]any)["invalid"].(float64)) {
		t.Fatal("error mutated history")
	}
	if _, ok := input[0].(map[string]any)["content"]; ok {
		t.Fatal("error mutated content")
	}
}
