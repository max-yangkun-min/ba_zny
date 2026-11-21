package sessions

import (
	"encoding/json"
	"testing"
)

func TestReplaySliceFollowsActiveBranchAndSkipsNotifications(t *testing.T) {
	history := History{
		ActiveBranch: "next",
		Entries: []Entry{
			{ID: "first", Kind: "message", Message: json.RawMessage(`{"role":"user","content":"开始"}`)},
			{ID: "abandoned", ParentID: "first", Kind: "message", Message: json.RawMessage(`{"role":"user","content":"不应被回放"}`)},
			{ID: "notification", ParentID: "first", Kind: "message", Message: json.RawMessage(`{"role":"user","content":"<system-notification>后台完成</system-notification>"}`)},
			{ID: "child", ParentID: "notification", Kind: "message", Message: json.RawMessage(`{"role":"user","content":"子智能体已完成"}`),
				Extra: map[string]json.RawMessage{"input_source": json.RawMessage(`{"source_kind":"subagent","source_session_id":"child01"}`)}},
			{ID: "answer", ParentID: "child", Kind: "message", Message: json.RawMessage(`{"role":"assistant","content":"完成"}`)},
			{ID: "next", ParentID: "answer", Kind: "message", Message: json.RawMessage(`{"role":"user","content":"继续"}`)},
		},
	}
	first, ok := history.ReplaySlice("")
	if !ok || first.Next == nil || *first.Next != "next" || len(first.Entries) != 3 || first.Entries[2].ID != "answer" {
		t.Fatalf("unexpected first slice: %+v", first)
	}
	if history.LatestReplayInputID() != "next" {
		t.Fatal("supplemental input is not a recording boundary")
	}
	previous := history
	previous.ActiveBranch = "answer"
	if previous.LatestReplayInputID() != first.ID {
		t.Fatal("a system notification became a recording boundary")
	}
	last, ok := history.ReplaySlice(*first.Next)
	if !ok || last.Next != nil || !ReplayInputMatches(json.RawMessage(`[{"type":"text","text":"继续"}]`), last.Input) {
		t.Fatalf("unexpected last slice: %+v", last)
	}
	if _, ok := history.ReplaySlice("abandoned"); ok {
		t.Fatal("abandoned branch is replayable")
	}
}

func TestReplayWithoutFailedToolsScopesReusedCallIDsToAssistantTurn(t *testing.T) {
	turn := ReplaySlice{Entries: []Entry{
		{ID: "retry", Message: json.RawMessage(`{"role":"assistant","content":"","tool_calls":[{"id":"call"}]}`)},
		{ID: "failed", Message: json.RawMessage(`{"role":"tool","tool_call_id":"call","_error":true}`)},
		{ID: "mixed", Message: json.RawMessage(`{"role":"assistant","content":"保留正文","tool_calls":[{"id":"call"},{"id":"other"}]}`)},
		{ID: "success", Message: json.RawMessage(`{"role":"tool","tool_call_id":"call","content":"OK"}`)},
		{ID: "other-failed", Message: json.RawMessage(`{"role":"tool","tool_call_id":"other","_error":true}`)},
	}}
	visible := turn.WithoutFailedTools()
	if len(visible) != 2 || visible[0].ID != "mixed" || visible[1].ID != "success" {
		t.Fatalf("unexpected visible entries: %+v", visible)
	}
	var message struct {
		Content   string
		ToolCalls []struct{ ID string } `json:"tool_calls"`
	}
	if err := json.Unmarshal(visible[0].Message, &message); err != nil || message.Content != "保留正文" ||
		len(message.ToolCalls) != 1 || message.ToolCalls[0].ID != "call" {
		t.Fatalf("unexpected surviving assistant message: %s", visible[0].Message)
	}
}
