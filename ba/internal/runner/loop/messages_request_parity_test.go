package loop

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

// Exercise the history -> prepareConversation -> real HTTP boundary, rather
// than assuming that helper output is the body eventually sent to a provider.
func TestRequestNormalizationStrictProviderBoundary(t *testing.T) {
	for _, name := range []string{
		"valid_control", "user_content_missing", "user_content_null",
		"assistant_content_missing", "assistant_content_null", "tool_content_missing", "tool_content_null",
		"arguments_dict", "arguments_empty", "arguments_missing", "arguments_null", "arguments_malformed",
		"display_name", "type_missing", "arguments_array", "arguments_number", "arguments_boolean",
	} {
		t.Run(name, func(t *testing.T) {
			function := map[string]any{"name": "Read", "arguments": `{"path":"notes.txt"}`}
			call := map[string]any{"id": "call_primary", "type": "function", "function": function}
			user := map[string]any{"role": "user", "content": "read file"}
			assistant := map[string]any{"role": "assistant", "content": "", "tool_calls": []any{call}}
			tool := map[string]any{"role": "tool", "tool_call_id": "call_primary", "content": "VALID_RESULT"}
			switch name {
			case "user_content_missing":
				delete(user, "content")
			case "user_content_null":
				user["content"] = nil
			case "assistant_content_missing":
				delete(assistant, "content")
			case "assistant_content_null":
				assistant["content"] = nil
			case "tool_content_missing":
				delete(tool, "content")
			case "tool_content_null":
				tool["content"] = nil
			case "arguments_array":
				function["arguments"] = []any{}
			case "arguments_number":
				function["arguments"] = float64(42)
			case "arguments_boolean":
				function["arguments"] = true
			case "arguments_dict":
				function["arguments"] = map[string]any{"path": "中文<&>.txt", "nested": map[string]any{"n": 1}}
			case "arguments_empty":
				function["arguments"] = ""
			case "arguments_missing":
				delete(function, "arguments")
			case "arguments_null":
				function["arguments"] = nil
			case "arguments_malformed":
				function["arguments"] = `{"path":`
			case "display_name":
				call["display_name"] = "Readable Read"
			case "type_missing":
				delete(call, "type")
			}
			var entries []sessions.Entry
			for i, message := range []map[string]any{user, assistant, tool, {"role": "user", "content": "continue"}} {
				entry := sessions.Entry{Kind: "message", ID: fmt.Sprintf("entry_%d", i), LoopName: "root", LogSeq: uint64(i + 1), Message: parityJSON(t, message)}
				if i > 0 {
					entry.ParentID = entries[i-1].ID
				}
				entries = append(entries, entry)
			}
			before := parityJSON(t, entries)
			wire := parityHTTP(t, name, modelHistory(entries), "text")
			if !bytes.Equal(before, parityJSON(t, entries)) {
				t.Fatal("durable entries mutated")
			}
			var sentCall map[string]any
			for _, message := range wire {
				if calls, ok := message["tool_calls"].([]any); ok && len(calls) > 0 {
					sentCall = calls[0].(map[string]any)
				}
			}
			if sentCall == nil {
				t.Fatal("call was lost")
			}
			arguments, ok := sentCall["function"].(map[string]any)["arguments"].(string)
			if !ok {
				t.Fatal("arguments are not a string")
			}
			var parsed any
			if err := json.Unmarshal([]byte(arguments), &parsed); err != nil {
				t.Fatal(err)
			}
			switch name {
			case "arguments_dict":
				if !reflect.DeepEqual(parsed, map[string]any{"path": "中文<&>.txt", "nested": map[string]any{"n": float64(1)}}) {
					t.Fatalf("object arguments changed: %s", arguments)
				}
			case "arguments_empty", "arguments_missing", "arguments_null", "arguments_array", "arguments_number", "arguments_boolean":
				if !reflect.DeepEqual(parsed, map[string]any{}) {
					t.Fatalf("empty arguments = %s; want {}", arguments)
				}
			case "arguments_malformed":
				payload, ok := parsed.(map[string]any)
				if !ok || payload["original_malformed_arguments"] != `{"path":` || payload["error"] == "" {
					t.Fatalf("malformed arguments not preserved: %s", arguments)
				}
			default:
				if arguments != `{"path":"notes.txt"}` {
					t.Fatalf("valid argument bytes changed: %s", arguments)
				}
			}
		})
	}
}

// old_producer.py invokes the unchanged legacy core loop and host callback,
// saves real JSONL, and computes full ContextBuilder and request-preparation
// outputs. The two callback-only shapes are explicitly labeled in cases.json.
func TestRequestNormalizationOldProducerReplay(t *testing.T) {
	root := os.Getenv("REQUEST_PARITY_PRODUCER")
	if root == "" {
		t.Skip("set REQUEST_PARITY_PRODUCER to old_producer.py output")
	}
	var cases []struct {
		Name      string `json:"name"`
		ImageMode string `json:"image_mode"`
	}
	parityReadJSON(t, filepath.Join(root, "cases.json"), &cases)
	if len(cases) < 11 {
		t.Fatal("incomplete legacy producer fixtures")
	}
	for _, tc := range cases {
		t.Run(tc.Name, func(t *testing.T) {
			source := filepath.Join(root, tc.Name+".session.jsonl")
			original, err := os.ReadFile(source)
			if err != nil {
				t.Fatal(err)
			}
			historyRoot := t.TempDir()
			copyPath := filepath.Join(historyRoot, "session.jsonl")
			if err := os.WriteFile(copyPath, original, 0600); err != nil {
				t.Fatal(err)
			}
			history, err := sessions.ReadHistory(historyRoot)
			if err != nil {
				t.Fatal(err)
			}
			entries := history.ActiveBranchEntries()
			beforeEntries := parityJSON(t, entries)
			messages := modelHistory(entries)
			var expectedContext []any
			parityReadJSON(t, filepath.Join(root, tc.Name+".reconstructed.json"), &expectedContext)
			if !bytes.Equal(parityJSON(t, messages), parityJSON(t, expectedContext)) {
				t.Fatalf("modelHistory differs from old ContextBuilder\nGo: %s\nPython: %s", parityJSON(t, messages), parityJSON(t, expectedContext))
			}
			wire := parityHTTP(t, "producer_"+tc.Name, messages, tc.ImageMode)
			var expectedWire []map[string]any
			parityReadJSON(t, filepath.Join(root, tc.Name+".python-wire.json"), &expectedWire)
			if !reflect.DeepEqual(paritySemanticArguments(t, wire), paritySemanticArguments(t, expectedWire)) {
				t.Errorf("wire differs from complete old prepare_messages_for_request\nGo: %s\nPython: %s", parityJSON(t, wire), parityJSON(t, expectedWire))
			}
			if !bytes.Equal(beforeEntries, parityJSON(t, entries)) {
				t.Error("retained entries mutated")
			}
			for _, path := range []string{source, copyPath} {
				after, err := os.ReadFile(path)
				if err != nil || !bytes.Equal(original, after) {
					t.Errorf("persisted history changed: %s", path)
				}
			}
		})
	}
}

func parityHTTP(t *testing.T, name string, messages []any, imageMode string) []map[string]any {
	t.Helper()
	before := parityJSON(t, messages)
	provider := serverapi.Provider{Model: "fixture", SupportsVision: imageMode != "text", ToolResultImageMode: imageMode}
	prepared, err := prepareConversation("test system", messages, provider, "", t.TempDir(), "fixture", nil)
	if err != nil {
		t.Fatal(err)
	}
	bodies := make(chan []byte, 1)
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body json.RawMessage
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
			return
		}
		bodies <- body
		w.Header().Set("Content-Type", "application/json")
		if problem := parityWireViolation(body, imageMode == "inline"); problem != "" {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"message": problem, "type": "invalid_request_error"}})
			return
		}
		fmt.Fprint(w, `{"choices":[{"message":{"role":"assistant","content":"done"},"finish_reason":"stop"}]}`)
	}))
	defer endpoint.Close()
	_, err = llm.New().Complete(context.Background(), llm.Request{URL: endpoint.URL, Model: "fixture", Messages: prepared, ExtraBody: map[string]any{"stream": false}}, nil)
	if err != nil {
		t.Errorf("strict provider rejected retained history: %v", err)
	}
	var body []byte
	select {
	case body = <-bodies:
	default:
		t.Fatal("no actual HTTP request")
	}
	if out := os.Getenv("REQUEST_PARITY_EVIDENCE"); out != "" {
		if err := os.WriteFile(filepath.Join(out, name+".wire.json"), append(body, '\n'), 0600); err != nil {
			t.Fatal(err)
		}
	}
	t.Logf("actual_provider_body=%s", body)
	if !bytes.Equal(before, parityJSON(t, messages)) {
		t.Error("reconstructed history mutated")
	}
	var request struct {
		Messages []map[string]any `json:"messages"`
	}
	if err := json.Unmarshal(body, &request); err != nil {
		t.Fatal(err)
	}
	return request.Messages
}

// This mock models the strict OpenAI-compatible dialect covered by this fix:
// content must be present/non-null; function calls contain only wire fields,
// valid JSON string arguments, unique IDs, and contiguous complete results.
func parityWireViolation(body []byte, inline bool) string {
	var request struct {
		Messages []map[string]any `json:"messages"`
	}
	if json.Unmarshal(body, &request) != nil {
		return "invalid JSON"
	}
	seen, pending := map[string]bool{}, map[string]bool{}
	for index, message := range request.Messages {
		content, present := message["content"]
		if !present || content == nil {
			return fmt.Sprintf("messages[%d].content must be present and non-null", index)
		}
		switch content.(type) {
		case string, []any:
		default:
			return "content must be string or content parts"
		}
		if message["role"] == "tool" {
			if _, ok := content.([]any); ok && !inline {
				return "tool content parts require inline image mode"
			}
			id, _ := message["tool_call_id"].(string)
			if !pending[id] {
				return "orphan or repeated tool result"
			}
			delete(pending, id)
			continue
		}
		if len(pending) > 0 {
			return "tool results must close the contiguous assistant batch"
		}
		calls, _ := message["tool_calls"].([]any)
		for _, raw := range calls {
			call, ok := raw.(map[string]any)
			if !ok {
				return "tool call must be an object"
			}
			for key := range call {
				if key != "id" && key != "type" && key != "function" {
					return "unknown tool call field: " + key
				}
			}
			id, _ := call["id"].(string)
			if id == "" || seen[id] {
				return "tool call IDs must be unique nonempty strings"
			}
			if call["type"] != "function" {
				return "tool call type must be function"
			}
			function, ok := call["function"].(map[string]any)
			if !ok {
				return "tool call function must be an object"
			}
			if name, ok := function["name"].(string); !ok || name == "" {
				return "function name must be nonempty string"
			}
			arguments, ok := function["arguments"].(string)
			if !ok || !json.Valid([]byte(arguments)) {
				return "function arguments must be a valid JSON string"
			}
			seen[id], pending[id] = true, true
		}
	}
	if len(pending) > 0 {
		return "missing tool results"
	}
	return ""
}

func parityJSON(t *testing.T, value any) []byte {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func parityReadJSON(t *testing.T, path string, target any) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(raw, target); err != nil {
		t.Fatal(err)
	}
}

// Compare all message fields, decoding arguments only to ignore JSON whitespace
// and object key order. A repaired argument's original bytes must still match;
// Python/Go parser-specific explanatory wording is not a wire contract.
func paritySemanticArguments(t *testing.T, messages []map[string]any) []map[string]any {
	t.Helper()
	var copy []map[string]any
	if err := json.Unmarshal(parityJSON(t, messages), &copy); err != nil {
		t.Fatal(err)
	}
	for _, message := range copy {
		calls, _ := message["tool_calls"].([]any)
		for _, raw := range calls {
			function := raw.(map[string]any)["function"].(map[string]any)
			arguments, ok := function["arguments"].(string)
			if !ok {
				continue
			}
			var value any
			if json.Unmarshal([]byte(arguments), &value) != nil {
				continue
			}
			if object, ok := value.(map[string]any); ok {
				if _, repaired := object["original_malformed_arguments"]; repaired {
					if diagnostic, ok := object["error"].(string); !ok || !strings.Contains(diagnostic, "original_malformed_arguments") {
						t.Errorf("repair diagnostic omits original-argument pointer: %s", arguments)
					}
					object["error"] = "<parser-specific diagnostic>"
				}
			}
			function["arguments"] = value
		}
	}
	return copy
}

func TestRequestNormalizationNonStringIDsStrictProvider(t *testing.T) {
	for _, tc := range []struct {
		name string
		id   any
	}{
		{"null", nil}, {"number", float64(42)}, {"boolean", true}, {"array", []any{"x"}}, {"object", map[string]any{"id": "x"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			call := map[string]any{"id": tc.id, "type": "function", "function": map[string]any{"name": "Read", "arguments": "{}"}}
			messages := []map[string]any{{"role": "user", "content": "read"}, {"role": "assistant", "content": "", "tool_calls": []any{call}},
				{"role": "tool", "tool_call_id": tc.id, "content": "ANONYMOUS_DROP"}, {"role": "user", "content": "continue"}}
			entries := make([]sessions.Entry, len(messages))
			for i, m := range messages {
				entries[i] = sessions.Entry{Kind: "message", ID: fmt.Sprintf("id_case_%d", i), LoopName: "root", LogSeq: uint64(i + 1), Message: parityJSON(t, m)}
				if i > 0 {
					entries[i].ParentID = entries[i-1].ID
				}
			}
			before := parityJSON(t, entries)
			wire := parityHTTP(t, "id_"+tc.name, modelHistory(entries), "text")
			if !bytes.Equal(before, parityJSON(t, entries)) {
				t.Fatal("history mutated")
			}
			if bytes.Contains(parityJSON(t, wire), []byte("ANONYMOUS_DROP")) {
				t.Fatal("anonymous result invented")
			}
			calls, results := 0, 0
			var id string
			for _, m := range wire {
				if list, ok := m["tool_calls"].([]any); ok {
					calls += len(list)
					id = list[0].(map[string]any)["id"].(string)
				}
				if m["role"] == "tool" {
					results++
					if m["tool_call_id"] != id || !strings.Contains(m["content"].(string), "没有返回结果") {
						t.Fatalf("wrong synthetic result: %v", m)
					}
				}
			}
			if calls != 1 || results != 1 || id == "" {
				t.Fatalf("lost repaired call: %v", wire)
			}
		})
	}
}
