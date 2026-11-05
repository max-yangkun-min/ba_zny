package projections

import (
	"encoding/json"
	"fmt"
	"reflect"
	"testing"
)

func TestHistoryReducerAppendMatchesRebuild(t *testing.T) {
	records := []string{
		`{"kind":"message","id":"u","message":{"role":"user","content":"question"}}`,
		`{"kind":"message","id":"a","parent_id":"u","message":{"role":"assistant","tool_calls":[{"id":"q","function":{"name":"AskUserQuestion","arguments":"{\"questions\":[{\"question\":\"choose\",\"options\":[\"A\",\"B\"]}]}"}},{"id":"write","function":{"name":"Write","arguments":"{}"}},{"id":"fork","function":{"name":"Agent","arguments":"{}"}}]}}`,
		`{"kind":"run_end","status":"waiting_for_input","pause_tool_data":{"name":"AskUserQuestion","tool_call_id":"q"}}`,
		`{"kind":"ask_user_answer","id":"answer","data":{"tool_call_id":"q","answer":"A"}}`,
		`{"kind":"message","id":"result","parent_id":"a","message":{"role":"tool","tool_call_id":"write","content":"report.csv","_duration_ms":12,"_evidence":{"items":[{"id":"ref1","title":"contract"}]}}}`,
		`{"kind":"tool_ui","id":"ui","loop_name":"root","data":{"tool_call_id":"write","ui":{"uri":"ui://report"}}}`,
		`{"kind":"turn_timing","data":{"turn_id":"a","first_token_delivery_ms":18}}`,
		`{"kind":"turn_timing","data":{"turn_id":"a","first_token_delivery_ms":20}}`,
		`{"kind":"message","id":"final","parent_id":"result","message":{"role":"assistant","content":"done"}}`,
		`{"kind":"post_chat_followup","data":{"assistant_entry_id":"final","status":"available","suggestions":["next"]}}`,
	}
	reducer := NewHistoryReducer(NewBuilder(BuilderOptions{}))
	nodes, annotations := []map[string]any{}, []map[string]any{}
	for i, raw := range records {
		var record map[string]any
		if err := decodeUseNumber([]byte(raw), &record); err != nil {
			t.Fatal(err)
		}
		batchNodes, batchAnnotations := []map[string]any{}, []map[string]any{}
		kind := asString(record["kind"])
		if kind == "turn_timing" || kind == "post_chat_followup" {
			annotations = append(annotations, record)
			batchAnnotations = append(batchAnnotations, record)
		} else {
			nodes = append(nodes, record)
			batchNodes = append(batchNodes, record)
		}
		if err := reducer.Append(batchNodes, batchAnnotations); err != nil {
			t.Fatal(err)
		}
		rebuilt, err := NewBuilder(BuilderOptions{}).buildTurnsFromEntries(nodes, annotations)
		if err != nil {
			t.Fatal(err)
		}
		a, _ := json.Marshal(rebuilt)
		b, _ := json.Marshal(reducer.Turns())
		if string(a) != string(b) {
			t.Fatalf("record %d: rebuild=%s append=%s", i, a, b)
		}
	}
}

func TestHistoryReducerOrdinaryAppendWorkIsConstant(t *testing.T) {
	for _, count := range []int{10, 1000, 10000} {
		t.Run(fmt.Sprint(count), func(t *testing.T) {
			reducer := NewHistoryReducer(NewBuilder(BuilderOptions{}))
			records := make([]map[string]any, 0, count)
			for i := 0; i < count; i++ {
				records = append(records, map[string]any{"kind": "message", "id": fmt.Sprint(i), "message": map[string]any{"role": "assistant", "content": "old"}})
			}
			if err := reducer.Append(records, nil); err != nil {
				t.Fatal(err)
			}
			published := reducer.Changed()
			before := reducer.RecordsProcessed
			if err := reducer.Append([]map[string]any{{"kind": "message", "id": "new", "message": map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{"id": "call", "function": map[string]any{"name": "Write", "arguments": "{}"}}}}}}, nil); err != nil {
				t.Fatal(err)
			}
			if reducer.RecordsProcessed-before != 1 || len(reducer.Changed()) != 1 {
				t.Fatal("append touched old history")
			}
			snapshot := reducer.Changed()[0]
			before = reducer.RecordsProcessed
			if err := reducer.Append([]map[string]any{{"kind": "tool_result", "data": map[string]any{"tool_call_id": "call", "content": "report.csv"}}}, nil); err != nil {
				t.Fatal(err)
			}
			if reducer.RecordsProcessed-before != 1 || len(reducer.Changed()) != 1 {
				t.Fatal("tool result touched old history")
			}
			if snapshot.ToolCalls[0].Result != nil || !reflect.DeepEqual(published[len(published)-1].Blocks, recordsToBlocks("old")) {
				t.Fatal("append mutated published snapshot")
			}
			before = reducer.RecordsProcessed
			if err := reducer.Append(nil, []map[string]any{{"kind": "turn_timing", "data": map[string]any{"turn_id": "0", "first_token_delivery_ms": 12}}}); err != nil {
				t.Fatal(err)
			}
			if reducer.RecordsProcessed-before != 1 || len(reducer.Changed()) != 1 || reducer.Changed()[0].TurnID != "0" {
				t.Fatal("late annotation did not target only its old turn")
			}
			t.Logf("history=%d append_records=1 append_turns=1 tool_records=1 tool_turns=1 late_records=1 late_turns=1", count)
		})
	}
}
func recordsToBlocks(content string) []ContentBlock {
	return []ContentBlock{{Type: ContentText, Content: content}}
}

// 批量重建时所有 entries 先处理完，多条 post_chat_followup 必须按
// assistant_entry_id 各自挂回自己那一轮，不能只看 latestRootMessage——那会让
// 除最后一轮以外的小结全部丢掉。
func TestHistoryReducerKeepsEveryFollowupOnBatchRebuild(t *testing.T) {
	records := []string{
		`{"kind":"message","id":"u1","message":{"role":"user","content":"first"}}`,
		`{"kind":"message","id":"a1","parent_id":"u1","message":{"role":"assistant","content":"first done"}}`,
		`{"kind":"post_chat_followup","data":{"assistant_entry_id":"a1","recaption":"first summary"}}`,
		`{"kind":"message","id":"u2","parent_id":"a1","message":{"role":"user","content":"second"}}`,
		`{"kind":"message","id":"a2","parent_id":"u2","message":{"role":"assistant","content":"second done"}}`,
		`{"kind":"post_chat_followup","data":{"assistant_entry_id":"a2","recaption":"second summary"}}`,
	}
	nodes, annotations := []map[string]any{}, []map[string]any{}
	for _, raw := range records {
		var record map[string]any
		if err := decodeUseNumber([]byte(raw), &record); err != nil {
			t.Fatal(err)
		}
		if asString(record["kind"]) == "post_chat_followup" {
			annotations = append(annotations, record)
		} else {
			nodes = append(nodes, record)
		}
	}
	turns, err := NewBuilder(BuilderOptions{}).buildTurnsFromEntries(nodes, annotations)
	if err != nil {
		t.Fatal(err)
	}
	summaryByTurn := map[string]string{}
	for _, turn := range turns {
		if turn.PostChatFollowup != nil {
			summaryByTurn[turn.TurnID] = turn.PostChatFollowup.Recaption
		}
	}
	if summaryByTurn["a1"] != "first summary" {
		t.Fatalf("a1 followup lost on batch rebuild: %v", summaryByTurn)
	}
	if summaryByTurn["a2"] != "second summary" {
		t.Fatalf("a2 followup missing: %v", summaryByTurn)
	}
}
