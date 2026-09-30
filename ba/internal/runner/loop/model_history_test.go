package loop

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
)

// The expected messages in this fixture are produced by Python
// ContextBuilder.build_llm_context / build_child_llm_context. The Python test
// recalculates them from the same entries to catch drift on either side.
func TestModelHistoryMatchesPython(t *testing.T) {
	var fixture struct {
		Root []struct {
			Name     string           `json:"name"`
			Entries  []sessions.Entry `json:"entries"`
			Expected []any            `json:"expected"`
		} `json:"root"`
		Child struct {
			LoopName              string           `json:"loop_name"`
			Prompt                string           `json:"prompt"`
			ParentHistorySnapshot []any            `json:"parent_history_snapshot"`
			Entries               []sessions.Entry `json:"entries"`
			Expected              []any            `json:"expected"`
		} `json:"child"`
	}
	data, err := os.ReadFile("testdata/model_history.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	for _, test := range fixture.Root {
		t.Run(test.Name, func(t *testing.T) {
			actual := modelHistory(test.Entries)
			if !sameMessages(actual, test.Expected) {
				got, _ := json.MarshalIndent(actual, "", "  ")
				want, _ := json.MarshalIndent(test.Expected, "", "  ")
				t.Fatalf("Go model history differs from Python\ngot: %s\nwant: %s", got, want)
			}
		})
	}
	providerMessages, err := llm.NormalizeMessages(modelHistory(fixture.Root[0].Entries), llm.MessageOptions{SupportsVision: true})
	if err != nil {
		t.Fatal(err)
	}
	answered := false
	for _, value := range providerMessages {
		message := value.(map[string]any)
		if message["role"] == "tool" && message["tool_call_id"] == "q-root" {
			answered = message["content"] == "选 B"
		}
	}
	if !answered {
		t.Fatalf("root answer was replaced with an interrupted tool result: %#v", providerMessages)
	}
	for _, loopName := range []string{fixture.Child.LoopName, "workflow:step"} {
		entries := append([]sessions.Entry(nil), fixture.Child.Entries...)
		for i := range entries {
			if entries[i].LoopName == fixture.Child.LoopName {
				entries[i].LoopName = loopName
			}
		}
		contextMessages, interactionMessages := modelChildHistory(entries, loopName)
		child := append([]any(nil), fixture.Child.ParentHistorySnapshot...)
		child = append(child, contextMessages...)
		child = append(child, map[string]any{"role": "user", "content": fixture.Child.Prompt})
		child = append(child, interactionMessages...)
		actual := repairToolSequences(child)
		if !sameMessages(actual, fixture.Child.Expected) {
			got, _ := json.MarshalIndent(actual, "", "  ")
			want, _ := json.MarshalIndent(fixture.Child.Expected, "", "  ")
			t.Fatalf("Go %s history differs from Python\ngot: %s\nwant: %s", loopName, got, want)
		}
	}
}

func sameMessages(left, right []any) bool {
	a, _ := json.Marshal(left)
	b, _ := json.Marshal(right)
	return bytes.Equal(a, b)
}

func TestParentHistorySnapshotExcludesContextAndPairsCalls(t *testing.T) {
	snapshot := parentHistorySnapshot([]any{
		map[string]any{"role": "system", "content": "child context", "_context": true},
		map[string]any{"role": "user", "content": "parent request"},
		map[string]any{"role": "assistant", "content": "", "tool_calls": []any{map[string]any{"id": "fork"}}},
	})
	var messages []any
	for _, raw := range snapshot {
		var message map[string]any
		if err := json.Unmarshal(raw, &message); err != nil {
			t.Fatal(err)
		}
		messages = append(messages, message)
	}
	if len(messages) != 3 || messages[0].(map[string]any)["content"] != "parent request" ||
		messages[2].(map[string]any)["tool_call_id"] != "fork" {
		t.Fatalf("invalid frozen parent snapshot: %#v", messages)
	}
}

func TestParentHistorySnapshotKeepsSuccessfulToolResults(t *testing.T) {
	call := llm.ToolCall{ID: "read", Type: "function"}
	call.Function.Name = "Read"
	call.Function.Arguments = `{"path":"file"}`
	encoded, _ := json.Marshal([]llm.ToolCall{call})
	var jsonCalls []any
	if err := json.Unmarshal(encoded, &jsonCalls); err != nil {
		t.Fatal(err)
	}
	for _, calls := range []any{[]llm.ToolCall{call}, jsonCalls} {
		snapshot := parentHistorySnapshot([]any{
			map[string]any{"role": "user", "content": "parent request"},
			map[string]any{"role": "assistant", "content": "", "tool_calls": calls},
			map[string]any{"role": "tool", "tool_call_id": "read", "content": "successful output"},
			map[string]any{"role": "assistant", "content": "", "tool_calls": []llm.ToolCall{{ID: "fork", Type: "function"}}},
		})
		var restored []any
		for _, raw := range snapshot {
			var message map[string]any
			if err := json.Unmarshal(raw, &message); err != nil {
				t.Fatal(err)
			}
			restored = append(restored, message)
		}
		restored = repairToolSequences(restored)
		if len(restored) != 5 || restored[2].(map[string]any)["content"] != "successful output" || restored[4].(map[string]any)["tool_call_id"] != "fork" {
			t.Fatalf("restored parent snapshot lost tool output: %#v", restored)
		}
	}
}

func TestChildImageFilterIsOnlyAppliedToModelContext(t *testing.T) {
	image := json.RawMessage(`{"role":"tool","tool_call_id":"read","content":[{"type":"text","text":"识别结果"},{"type":"image_url","image_url":{"url":"data:image/png;base64,abc"}}]}`)
	entries := []sessions.Entry{{Kind: "message", ID: "read", LoopName: "agent:1", Message: image}}
	filter, count := sessions.ChildImageFilter(entries)
	if count != 1 {
		t.Fatal(count)
	}
	entries = append(entries, filter)
	_, messages := modelChildHistory(entries, "agent:1")
	encoded, _ := json.Marshal(messages)
	if bytes.Contains(encoded, []byte("image_url")) || !bytes.Contains(encoded, []byte("识别结果")) {
		t.Fatalf("messages=%s", encoded)
	}
	if !bytes.Contains(entries[0].Message, []byte("image_url")) {
		t.Fatal("history image changed")
	}
}

func TestTopicAssetDisplayReferencesDoNotEnterModelMessage(t *testing.T) {
	entries := []sessions.Entry{{Kind: "message", ID: "u", Message: json.RawMessage(`{"role":"user","content":"review this","topic_asset_refs":[{"topic_id":"topic","path":"report.txt"}]}`)}}
	messages := modelHistory(entries)
	if len(messages) != 1 {
		t.Fatal(messages)
	}
	message := messages[0].(map[string]any)
	if _, exists := message["topic_asset_refs"]; exists {
		t.Fatal("historical display refs leaked into LLM input")
	}
	if message["content"] != "review this" {
		t.Fatal(message)
	}
}
