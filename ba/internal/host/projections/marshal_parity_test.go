package projections

import (
	"encoding/json"
	"math"
	"reflect"
	"strings"
	"testing"
)

func TestProjectionMarshalMatchesLegacyWire(t *testing.T) {
	var turn TurnProjection
	if err := json.Unmarshal([]byte(`{
		"id":"history","first_token_delivery_ms":1e0,"saved_ratio":0.5000,
		"blocks":[{"type":"text","content":1e0},{"type":"text"},{"type":"text","content":null}],
		"tool_calls":[{"id":"tool","result":{"parsed":1.00}}],
		"post_chat_followup":{"assistant_entry_id":"history"}
	}`), &turn); err != nil {
		t.Fatal(err)
	}
	assertJSON := func(value any, want string) {
		t.Helper()
		raw, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		var actual, expected any
		if err := decodeUseNumber(raw, &actual); err != nil {
			t.Fatal(err)
		}
		if err := decodeUseNumber([]byte(want), &expected); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(actual, expected) {
			t.Fatalf("JSON mismatch\n got: %s\nwant: %s", raw, want)
		}
	}

	_, bridges := ExtractToolBridgePayload(`{"_meta":{"bridge":{"action":"x","payload":{"\ud800":"\udc00"}}}}`)
	surrogate := bridges[0]["payload"]
	block := ContentBlock{Type: ContentToolBridge, Content: surrogate}
	call := ToolCallProjection{ID: "tool", Result: surrogate, Evidence: surrogate}
	for _, item := range []struct {
		value any
		count int
	}{{block, 1}, {call, 2}} {
		raw, err := json.Marshal(item.value)
		if err != nil || strings.Count(string(raw), `"\ud800":"\udc00"`) != item.count {
			t.Fatalf("standalone surrogate wire = %s, %v", raw, err)
		}
	}

	assertJSON(PostChatFollowup{}, `{"assistant_entry_id":"","recaption":"","suggestions":[],"final_artifacts":[],"feedback_eligible":false,"feedback_scope":"latest_result"}`)
	assertJSON(ToolCallProjection{}, `{
		"id":"","tool_name":"","display_name":"","arguments":"","status":"pending","result":null,
		"duration_ms":null,"started_at":null,"ran_in_parallel":false,"subagent_runs":[],
		"pending_question_ref":null,"workflow_steps":null
	}`)
	assertJSON(turn.Blocks[0], `{"type":"text","content":1e0,"tool_call_id":null,"delivery_id":null,"tool_name":null,"display_name":null}`)

	turn.Blocks = append(turn.Blocks, block)
	turn.Blocks[0].Content = float64(1)
	turn.ToolCalls[0].Evidence = map[string]any{"standard_float": float64(1), "surrogate": surrogate}
	turn.ToolCalls[0].Result.(map[string]any)["python_float"] = float64(1)
	turn.ToolCalls[0].Result.(map[string]any)["surrogate"] = surrogate
	turn.Usage = map[string]any{"tokens": float64(1)}
	turn.ContextContent = surrogate
	turn.Sources = []any{float64(1)}
	turn.Refs = []map[string]any{{"ref": float64(1)}}
	turn.ContextAttachments = []map[string]any{}
	turn.ArchivedFiles = []map[string]any{}
	turn.ArchivedToolCalls = []map[string]any{{"time": float64(1)}}
	assertJSON(turn, `{
		"id":"history","sequence":0,"turn_id":"","loop_id":"","kind":"message","role":"","status":"",
		"error_message":null,"blocks":[
			{"type":"text","content":1.0,"tool_call_id":null,"delivery_id":null,"tool_name":null,"display_name":null},
			{"type":"text","content":"","tool_call_id":null,"delivery_id":null,"tool_name":null,"display_name":null},
			{"type":"text","content":null,"tool_call_id":null,"delivery_id":null,"tool_name":null,"display_name":null},
			{"type":"tool_bridge","content":{"�":"�"},"tool_call_id":null,"delivery_id":null,"tool_name":null,"display_name":null}
		],"tool_calls":[{
			"id":"tool","tool_name":"","display_name":"","arguments":"","status":"pending",
			"result":{"parsed":1.00,"python_float":1.0,"surrogate":{"�":"�"}},
			"evidence":{"standard_float":1,"surrogate":{"�":"�"}},"duration_ms":null,"started_at":null,
			"ran_in_parallel":false,"subagent_runs":[],"pending_question_ref":null,"workflow_steps":null
		}],"model":null,"usage":{"tokens":1.0},"duration_ms":null,"first_token_ms":null,
		"stream_duration_ms":null,"first_token_delivery_ms":1e0,"started_at":null,"has_reported_timing":false,
		"context_window":0,"memory_refs":null,"parent_fork_tool_call_id":null,"context_kind":null,"context_key":null,
		"context_name":null,"context_order":null,"context_action":null,"context_revision":null,
		"context_content":{"\ud800":"\udc00"},"display_title":null,"display_summary":null,"sources":[1.0],
		"client_request_id":null,"refs":[{"ref":1.0}],"topic_asset_refs":null,"compaction_id":null,
		"summary_preview":null,"summary_full":null,"archived_count":null,"archived_files":[],
		"archived_tool_calls":[{"time":1.0}],"tokens_before":null,"tokens_after":null,"saved_ratio":0.5000,
		"trigger":null,"failure_reason":null,"fallback_applied":null,"post_chat_followup":{
			"assistant_entry_id":"history","recaption":"","suggestions":[],"final_artifacts":[],
			"feedback_eligible":false,"feedback_scope":"latest_result"
		}
	}`)
	wire, err := json.Marshal(turn)
	if err != nil || strings.Count(string(wire), `"\ud800":"\udc00"`) != 1 {
		t.Fatalf("turn escapes = %s, %v", wire, err)
	}
	changed := 1.0
	turn.SavedRatio = &changed
	wire, err = json.Marshal(turn)
	if err != nil || !strings.Contains(string(wire), `"saved_ratio":1.0`) {
		t.Fatalf("changed saved ratio = %s, %v", wire, err)
	}
}

func TestProjectionMarshalRejectsNonFiniteValues(t *testing.T) {
	for _, number := range []float64{math.NaN(), math.Inf(1), math.Inf(-1)} {
		for _, value := range []any{
			ContentBlock{Content: number},
			ToolCallProjection{Result: number},
			ToolCallProjection{Evidence: number},
			TurnProjection{SavedRatio: &number},
			TurnProjection{ContextContent: number},
		} {
			if raw, err := json.Marshal(value); err == nil {
				t.Errorf("number %v in %T serialized as %s", number, value, raw)
			}
		}
	}
}
