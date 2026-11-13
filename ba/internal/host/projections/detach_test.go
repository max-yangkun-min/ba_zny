package projections

import (
	"encoding/json"
	"sync"
	"testing"
)

func TestDetachedTurnsKeepWireShapeAndOwnNestedPayloads(t *testing.T) {
	var turn TurnProjection
	if err := json.Unmarshal([]byte(`{"turn_id":"t","role":"assistant","blocks":[{"type":"tool_ui","content":{"nested":[{"value":"before"}]},"tool_call_id":"call"}],"tool_calls":[{"id":"call","tool_name":"Bash","evidence":{"cmd":["before"]},"result":{"out":["before"]}}],"usage":{"input_tokens":10},"memory_refs":[{"id":1,"skill_name":"skill-before"}],"first_token_delivery_ms":1.00,"saved_ratio":0.50,"context_attachments":[{"nested":["before"]}],"post_chat_followup":{"suggestions":["before"]}}`), &turn); err != nil {
		t.Fatal(err)
	}
	turn.Blocks = append(turn.Blocks, ContentBlock{
		Type: "preserved_test",
		Content: preservedKeyObject{
			"first": []any{map[string]any{"k": "before"}},
		},
	})
	turns := []TurnProjection{turn}
	before, err := json.Marshal(turns)
	if err != nil {
		t.Fatal(err)
	}
	detached := DetachTurns(turns)
	after, err := json.Marshal(detached)
	if err != nil || string(before) != string(after) {
		t.Fatalf("wire changed: %s != %s: %v", before, after, err)
	}
	// Marshal the detached page while the actor changes nested data in its
	// reducer. A shallow snapshot races and changes the response's contents.
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for range 100 {
			got, err := json.Marshal(detached)
			if err != nil || string(got) != string(before) {
				t.Errorf("detached page changed: %s %v", got, err)
				return
			}
		}
	}()
	for range 100 {
		turns[0].Blocks[0].Content.(map[string]any)["nested"].([]any)[0].(map[string]any)["value"] = "after"
		*turns[0].Blocks[0].ToolCallID = "after"
		turns[0].Blocks[0].contentRaw[0] = ' '
		turns[0].Blocks[1].Content.(preservedKeyObject)["first"].([]any)[0].(map[string]any)["k"] = "mutated"
		turns[0].Blocks[1].Content.(preservedKeyObject)["added"] = "mutated"
		turns[0].ToolCalls[0].Evidence.(map[string]any)["cmd"].([]any)[0] = "after"
		turns[0].ToolCalls[0].Result.(map[string]any)["out"].([]any)[0] = "after"
		turns[0].Usage["input_tokens"] = 999
		*turns[0].MemoryRefs[0].SkillName = "skill-after"
		turns[0].firstTokenDeliveryRaw[0] = '9'
		turns[0].savedRatioRaw[0] = '9'
		turns[0].ContextAttachments[0]["nested"].([]any)[0] = "after"
		turns[0].PostChatFollowup.Suggestions[0] = "after"
	}
	wg.Wait()
	if DetachTurns(nil) != nil {
		t.Fatal("nil page changed shape")
	}
}
