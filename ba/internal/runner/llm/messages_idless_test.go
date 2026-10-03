package llm

import (
	"bytes"
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func idlessCall(id string) map[string]any {
	call := map[string]any{"type": "function", "function": map[string]any{"name": "Read", "arguments": "{}"}}
	if id != "absent" {
		call["id"] = id
	}
	return call
}

func idlessAssistant(shape string, calls ...map[string]any) map[string]any {
	message := map[string]any{"role": "assistant", "content": ""}
	switch shape {
	case "any":
		values := make([]any, len(calls))
		for i, call := range calls {
			values[i] = call
		}
		message["tool_calls"] = values
	case "maps":
		message["tool_calls"] = calls
	case "typed":
		var values []ToolCall
		encoded, _ := json.Marshal(calls)
		if err := json.Unmarshal(encoded, &values); err != nil {
			panic(err)
		}
		message["tool_calls"] = values
	}
	return message
}

func idlessResult(id, text string) map[string]any {
	return map[string]any{"role": "tool", "tool_call_id": id, "content": text}
}

func idlessJSON(t *testing.T, value any) []byte {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return encoded
}

func TestNormalizeRetainedIDlessCalls(t *testing.T) {
	for _, shape := range []string{"any", "maps", "typed"} {
		for _, original := range []string{"absent", ""} {
			t.Run(shape+"/"+original, func(t *testing.T) {
				input := []any{idlessAssistant(shape, idlessCall(original)), idlessResult("", "DROP_EMPTY"),
					map[string]any{"role": "tool", "content": "DROP_ABSENT"},
					idlessResult("call_0_0", "DO_NOT_GUESS_GENERATED_REFERENCE"),
					map[string]any{"role": "user", "content": "continue"}}
				before := idlessJSON(t, input)
				got, err := NormalizeMessages(input, MessageOptions{})
				if err != nil {
					t.Fatal(err)
				}
				if len(got) != 3 {
					t.Fatalf("unexpected message count: %v", got)
				}
				ids := toolCallIDs(got[0].(map[string]any)["tool_calls"])
				result := got[1].(map[string]any)
				if !reflect.DeepEqual(ids, []string{"call_0_0"}) || result["role"] != "tool" || result["tool_call_id"] != ids[0] || !strings.Contains(result["content"].(string), "没有返回结果") {
					t.Fatalf("idless call not repaired with synthetic result: %v", got)
				}
				if !bytes.Equal(before, idlessJSON(t, input)) {
					t.Fatal("input mutated")
				}
				for _, next := range [][]any{input, got} {
					again, err := NormalizeMessages(next, MessageOptions{})
					if err != nil || !reflect.DeepEqual(got, again) {
						t.Fatalf("repair is not deterministic and idempotent: %v, %v", again, err)
					}
				}
				var reloaded []any
				if err := json.Unmarshal(before, &reloaded); err != nil {
					t.Fatal(err)
				}
				replayed, err := NormalizeMessages(reloaded, MessageOptions{})
				var wire, replayWire any
				if err := json.Unmarshal(idlessJSON(t, got), &wire); err != nil {
					t.Fatal(err)
				}
				if err := json.Unmarshal(idlessJSON(t, replayed), &replayWire); err != nil {
					t.Fatal(err)
				}
				if err != nil || !reflect.DeepEqual(wire, replayWire) {
					t.Fatalf("durable reload changed repaired request: %v", err)
				}
			})
		}
	}
}

func TestNormalizeRetainedIDlessCallsReserveFutureIDs(t *testing.T) {
	for _, shape := range []string{"any", "maps", "typed"} {
		t.Run(shape, func(t *testing.T) {
			input := []any{
				idlessAssistant(shape, idlessCall("absent"), idlessCall(""), idlessCall("repeat"), idlessCall("repeat")),
				idlessResult("", "DROP"), idlessResult("repeat", "FIRST"), idlessResult("repeat", "SECOND"),
				map[string]any{"role": "user", "content": "context"}, map[string]any{"role": "user", "content": "next"},
				idlessAssistant(shape, idlessCall("call_0_0"), idlessCall("call_0_0_0"), idlessCall("call_0_1"), idlessCall("repeat_1")),
				idlessResult("call_0_0", "FUTURE_ZERO"), idlessResult("call_0_0_0", "FUTURE_SUFFIX"),
				idlessResult("call_0_1", "FUTURE_ONE"), idlessResult("repeat_1", "FUTURE_REPEAT"),
				idlessAssistant(shape, idlessCall("")),
			}
			before := idlessJSON(t, input)
			got, err := NormalizeMessages(input, MessageOptions{})
			if err != nil {
				t.Fatal(err)
			}
			wantIDs := []string{"call_0_0_1", "call_0_1_0", "repeat", "repeat_2"}
			if ids := toolCallIDs(got[0].(map[string]any)["tool_calls"]); !reflect.DeepEqual(ids, wantIDs) {
				t.Fatalf("generated or duplicate ID stole a future ID: %v", ids)
			}
			if len(got) != 13 || got[5].(map[string]any)["content"] != "context\n\nnext" {
				t.Fatalf("adjacent user merge changed: %v", got)
			}
			if got[1].(map[string]any)["content"] != "FIRST" || got[1].(map[string]any)["tool_call_id"] != "repeat" || got[2].(map[string]any)["content"] != "SECOND" || got[2].(map[string]any)["tool_call_id"] != "repeat_2" {
				t.Fatalf("valid duplicate results lost or reordered: %v", got)
			}
			for i, id := range wantIDs[:2] {
				result := got[3+i].(map[string]any)
				if result["tool_call_id"] != id || !strings.Contains(result["content"].(string), "没有返回结果") {
					t.Fatalf("missing synthetic result: %v", result)
				}
			}
			for i, content := range []string{"FUTURE_ZERO", "FUTURE_SUFFIX", "FUTURE_ONE", "FUTURE_REPEAT"} {
				if got[7+i].(map[string]any)["content"] != content {
					t.Fatalf("future result lost: %v", got)
				}
			}
			if ids := toolCallIDs(got[11].(map[string]any)["tool_calls"]); !reflect.DeepEqual(ids, []string{"call_11_0"}) {
				t.Fatalf("later missing ID not unique: %v", ids)
			}
			if !bytes.Equal(before, idlessJSON(t, input)) {
				t.Fatal("input mutated")
			}
			again, err := NormalizeMessages(input, MessageOptions{})
			if err != nil || !reflect.DeepEqual(got, again) {
				t.Fatalf("nondeterministic repair: %v", err)
			}
		})
	}
}

func TestNormalizeRetainedNonStringIDsUseAnonymousRepair(t *testing.T) {
	for _, value := range []any{nil, 42, false, []any{}, map[string]any{"id": "nested"}} {
		for _, shape := range []string{"any", "maps"} {
			malformed := idlessCall("absent")
			malformed["id"] = value
			input := []any{idlessAssistant(shape, malformed, nil, idlessCall(""), idlessCall("valid")), idlessResult("valid", "KEEP")}
			before := idlessJSON(t, input)
			got, err := NormalizeMessages(input, MessageOptions{})
			if err != nil {
				t.Fatal(err)
			}
			encoded := idlessJSON(t, got[0].(map[string]any)["tool_calls"])
			var calls []any
			if err := json.Unmarshal(encoded, &calls); err != nil {
				t.Fatal(err)
			}
			if calls[0].(map[string]any)["id"] != "call_0_0" || calls[1] != nil {
				t.Fatalf("non-string ID was not repaired, or null call changed: %s", encoded)
			}
			if ids := toolCallIDs(got[0].(map[string]any)["tool_calls"]); !reflect.DeepEqual(ids, []string{"call_0_0", "call_0_2", "valid"}) || len(got) != 4 || got[1].(map[string]any)["content"] != "KEEP" {
				t.Fatalf("mixed valid/missing handling failed: %v", got)
			}
			if !bytes.Equal(before, idlessJSON(t, input)) {
				t.Fatal("input mutated")
			}
		}
	}
}

func TestNormalizeRetainedIDlessErrorDoesNotMutateInput(t *testing.T) {
	input := []any{idlessAssistant("maps", idlessCall("absent")), map[string]any{"role": "invalid"}}
	before := idlessJSON(t, input)
	if _, err := NormalizeMessages(input, MessageOptions{}); err == nil {
		t.Fatal("expected invalid role error")
	}
	if !bytes.Equal(before, idlessJSON(t, input)) {
		t.Fatal("error path mutated input")
	}
}

func TestNormalizeRetainedNonStringIDCollisionsAndResults(t *testing.T) {
	for _, value := range []any{nil, 42, true, []any{"x"}, map[string]any{"id": "x"}} {
		for _, shape := range []string{"any", "maps"} {
			call := idlessCall("absent")
			call["id"] = value
			input := []any{idlessAssistant(shape, call, idlessCall("call_0_0")),
				map[string]any{"role": "tool", "tool_call_id": value, "content": "ANONYMOUS_DROP"},
				idlessResult("call_0_0_0", "GUESSED_DROP"), idlessResult("call_0_0", "KEEP"),
				idlessAssistant(shape, idlessCall("call_0_0_0")), idlessResult("call_0_0_0", "LATER_KEEP")}
			before := idlessJSON(t, input)
			got, err := NormalizeMessages(input, MessageOptions{})
			if err != nil {
				t.Fatal(err)
			}
			wire := idlessJSON(t, got)
			if bytes.Contains(wire, []byte("ANONYMOUS_DROP")) || bytes.Contains(wire, []byte("GUESSED_DROP")) {
				t.Fatalf("invented result mapping: %s", wire)
			}
			if !bytes.Contains(wire, []byte("LATER_KEEP")) {
				t.Fatal("valid later result lost")
			}
			if ids := toolCallIDs(got[0].(map[string]any)["tool_calls"]); !reflect.DeepEqual(ids, []string{"call_0_0_1", "call_0_0"}) {
				t.Fatalf("collision allocation=%v", ids)
			}
			if !bytes.Equal(before, idlessJSON(t, input)) {
				t.Fatal("history mutated")
			}
			again, err := NormalizeMessages(got, MessageOptions{})
			if err != nil || !reflect.DeepEqual(got, again) {
				t.Fatalf("not idempotent: %v", err)
			}
		}
	}
}

func TestNormalizeRetainedFunctionEnvelopePythonParity(t *testing.T) {
	for _, shape := range []string{"any", "maps"} {
		for _, tc := range []struct {
			name     string
			function any
		}{
			{"absent", nil}, {"null", nil}, {"boolean", false}, {"number", 42}, {"string", "Read"}, {"array", []any{}}, {"object", map[string]any{}},
		} {
			t.Run(shape+"/"+tc.name, func(t *testing.T) {
				call := idlessCall("valid")
				call["function"] = tc.function
				if tc.name == "absent" {
					delete(call, "function")
				}
				input := []any{idlessAssistant(shape, call), idlessResult("valid", "KEEP")}
				before := idlessJSON(t, input)
				got, err := NormalizeMessages(input, MessageOptions{})
				if err != nil {
					t.Fatal(err)
				}
				var wire []map[string]any
				if err = json.Unmarshal(idlessJSON(t, got), &wire); err != nil {
					t.Fatal(err)
				}
				function := wire[0]["tool_calls"].([]any)[0].(map[string]any)["function"]
				if !reflect.DeepEqual(function, map[string]any{"name": "", "arguments": "{}"}) {
					t.Fatalf("wrong envelope: %v", function)
				}
				if !bytes.Equal(before, idlessJSON(t, input)) {
					t.Fatal("history mutated")
				}
			})
		}
	}
}
