package projections

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestBuilderPreservesMCPAppAcrossLiveAndHistory(t *testing.T) {
	ui := map[string]any{"resourceHTML": "<main>Mock Center</main>", "target": "inline", "height": 320,
		"mcpApp": map[string]any{"sourceId": "app-1", "toolInput": map[string]any{}}}
	b := NewBuilder(BuilderOptions{})
	now := time.Now().Truncate(time.Microsecond)
	b.OnEvent(testEvent("loop:turn", now, map[string]any{"turn_id": "a1"}))
	b.OnEvent(testEvent("llm:tool_call:created", now, map[string]any{"id": "call-1", "function": map[string]any{"name": "Bash", "arguments": "{}"}}))
	b.OnEvent(testEvent("tool:result:done", now, map[string]any{"tool_call_id": "call-1", "content": "ok"}))
	result := b.OnEvent(testEvent("loop:tool_ui", now, map[string]any{"tool_call_id": "call-1", "ui": ui}))
	live, ok := result.(TurnProjection)
	if !ok || live.Status != StatusCompleted {
		t.Fatalf("UI after completion must retain terminal status: %#v", result)
	}
	history, err := NewBuilder(BuilderOptions{}).FromHistory([]map[string]any{
		{"kind": "message", "id": "a1", "timestamp": now.Format("2006-01-02T15:04:05.000000"), "message": map[string]any{"role": "assistant", "content": "", "tool_calls": []any{map[string]any{"id": "call-1", "type": "function", "function": map[string]any{"name": "Bash", "arguments": "{}"}}}}},
		{"kind": "message", "id": "r1", "parent_id": "a1", "message": map[string]any{"role": "tool", "tool_call_id": "call-1", "content": "ok"}},
		{"kind": "tool_ui", "id": "u1", "parent_id": "r1", "data": map[string]any{"tool_call_id": "call-1", "ui": ui}},
	})
	if err != nil || len(history) != 1 {
		t.Fatalf("history=%#v err=%v", history, err)
	}
	liveUI := live.Blocks[len(live.Blocks)-1]
	historyUI := history[0].Blocks[len(history[0].Blocks)-1]
	if liveUI.Type != ContentToolUI || !reflect.DeepEqual(liveUI, historyUI) {
		t.Fatalf("UI lost or changed on reload: live=%#v history=%#v", liveUI, historyUI)
	}
	liveWire, _ := json.Marshal(live)
	historyWire, _ := json.Marshal(history[0])
	var liveFields, historyFields map[string]any
	_ = json.Unmarshal(liveWire, &liveFields)
	_ = json.Unmarshal(historyWire, &historyFields)
	delete(liveFields, "sequence")
	delete(historyFields, "sequence")
	if !reflect.DeepEqual(liveFields, historyFields) {
		t.Fatalf("MCP App fields differ: live=%s history=%s", liveWire, historyWire)
	}
}

func TestToolBridgeAttachmentRequiresOwner(t *testing.T) {
	state := &TurnState{Blocks: []ContentBlock{}, ToolCalls: []ToolCallProjection{{ID: "call-1", ToolName: "Map"}}}
	HandleToolBridgeEvent(state, map[string]any{"tool_call_id": "missing", "bridge": map[string]any{"action": "x"}})
	if len(state.Blocks) != 0 {
		t.Fatalf("stray bridge attached: %#v", state.Blocks)
	}
	HandleToolBridgeEvent(state, map[string]any{"tool_call_id": "call-1", "delivery_id": "d1", "bridge": map[string]any{"action": "map.highlight"}})
	if len(state.Blocks) != 1 || state.Blocks[0].Type != ContentToolBridge || *state.Blocks[0].ToolCallID != "call-1" {
		t.Fatalf("blocks=%#v", state.Blocks)
	}
}

func TestHistoryToolBridgeAndUITurns(t *testing.T) {
	projections := []TurnProjection{{
		ID: "a1", TurnID: "a1", LoopID: "root", Role: RoleAssistant, Status: StatusCompleted,
		Blocks: []ContentBlock{}, ToolCalls: []ToolCallProjection{{ID: "call-1", ToolName: "Map"}},
	}}
	ApplyHistoryToolBridgeEntry(projections, map[string]any{"id": "b1", "loop_name": "root", "data": map[string]any{"tool_call_id": "call-1", "bridge": map[string]any{"action": "map.highlight"}}})
	if len(projections[0].Blocks) != 1 || projections[0].Blocks[0].Type != ContentToolBridge {
		t.Fatalf("bridge=%#v", projections[0].Blocks)
	}
	ApplyHistoryToolUIEntry(&projections, map[string]any{"id": "u1", "loop_name": "root", "data": map[string]any{"tool_call_id": "call-1", "ui": map[string]any{"resourceHTML": "<p/>"}}}, func() int { return 2 })
	if len(projections[0].Blocks) != 2 || projections[0].Blocks[1].Type != ContentToolUI {
		t.Fatalf("ui owner=%#v", projections[0].Blocks)
	}
	ApplyHistoryToolUIEntry(&projections, map[string]any{"id": "u2", "loop_name": "root", "data": map[string]any{"tool_call_id": "orphan", "ui": map[string]any{"resourceUri": "http://example"}}}, func() int { return 3 })
	if len(projections) != 2 || projections[1].ID != "u2" || projections[1].Blocks[0].Type != ContentToolUI {
		t.Fatalf("orphan=%#v", projections)
	}
}

func TestHistoryMetadataUsesPythonStringCoercion(t *testing.T) {
	projections := []TurnProjection{{
		ID: "a1", TurnID: "a1", LoopID: "root", Role: RoleAssistant,
		Blocks: []ContentBlock{}, ToolCalls: []ToolCallProjection{{ID: "42", ToolName: "Map"}},
	}}
	ApplyHistoryToolBridgeEntry(projections, map[string]any{
		"id": json.Number("7"), "loop_name": json.Number("0"),
		"data": map[string]any{"tool_call_id": json.Number("42"), "bridge": map[string]any{"action": "x"}},
	})
	if len(projections[0].Blocks) != 1 {
		t.Fatalf("numeric bridge id did not match owner: %#v", projections[0].Blocks)
	}
	if projections[0].Blocks[0].DeliveryID == nil || *projections[0].Blocks[0].DeliveryID != "7" {
		t.Fatalf("delivery id=%v", projections[0].Blocks[0].DeliveryID)
	}
}

func TestHistoryMissingUICreatesEmptyStandaloneTurn(t *testing.T) {
	projections := []TurnProjection{{ID: "a1", TurnID: "a1", LoopID: "root", Role: RoleAssistant}}
	ApplyHistoryToolUIEntry(&projections, map[string]any{
		"id": json.Number("9"), "loop_name": json.Number("1"),
		"data": map[string]any{"tool_call_id": json.Number("42")},
	}, nil)
	if len(projections) != 2 {
		t.Fatalf("missing ui should create standalone turn: %#v", projections)
	}
	got := projections[1]
	if got.ID != "9" || got.LoopID != "1" || len(got.Blocks) != 1 || got.Blocks[0].Content == nil {
		t.Fatalf("standalone=%+v", got)
	}
	ui, ok := got.Blocks[0].Content.(map[string]any)
	if !ok || len(ui) != 0 {
		t.Fatalf("empty ui=%#v", got.Blocks[0].Content)
	}
}

func TestHistoryMissingIDFallbackHasEightHexCharacters(t *testing.T) {
	projections := []TurnProjection{}
	ApplyHistoryToolUIEntry(&projections, map[string]any{"data": map[string]any{"ui": map[string]any{"resourceHTML": "x"}}}, nil)
	if len(projections) != 1 || !strings.HasPrefix(projections[0].ID, "tool_ui:") || len(projections[0].ID) != len("tool_ui:")+8 {
		t.Fatalf("fallback id=%q", projections[0].ID)
	}
}

func TestFindHistoryProjectionSearchesNewestMatchingTurn(t *testing.T) {
	projections := []TurnProjection{
		{ID: "old", TurnID: "old", LoopID: "root", Role: RoleAssistant, ToolCalls: []ToolCallProjection{{ID: "call", ToolName: "x"}}},
		{ID: "new", TurnID: "new", LoopID: "root", Role: RoleAssistant, ToolCalls: []ToolCallProjection{{ID: "call", ToolName: "x"}}},
	}
	got := FindHistoryProjectionForToolCall(projections, "root", "call")
	if got == nil || got.ID != "new" {
		t.Fatalf("got=%v", got)
	}
}
