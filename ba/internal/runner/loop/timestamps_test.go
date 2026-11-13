package loop

import (
	"encoding/json"
	"reflect"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestEntryModelMessageMatchesModelHistoryForLiveSteerAndTools(t *testing.T) {
	userEntry := sessions.Entry{
		ID:        "steer-1",
		Kind:      "message",
		LoopName:  "root",
		Timestamp: "2026-11-12T16:02:00Z",
		Message:   json.RawMessage(`{"role":"user","content":"补充一条约束"}`),
		Extra: map[string]json.RawMessage{
			"received_at": json.RawMessage(`"2026-11-12T23:59:58+08:00"`),
			"time_zone":   json.RawMessage(`"Asia/Shanghai"`),
		},
	}
	assistantEntry := sessions.Entry{
		ID:        "a-1",
		Kind:      "message",
		LoopName:  "root",
		Timestamp: "2026-11-12T16:02:02Z",
		Message:   json.RawMessage(`{"role":"assistant","content":"","tool_calls":[{"id":"call-1"}]}`),
	}
	toolEntry := sessions.Entry{
		ID:        "t-1",
		Kind:      "message",
		LoopName:  "root",
		Timestamp: "2026-11-12T16:02:05.876Z",
		Message:   json.RawMessage(`{"role":"tool","tool_call_id":"call-1","name":"Bash","content":"exit 0"}`),
	}

	liveSteer, ok := entryModelMessage(userEntry)
	if !ok {
		t.Fatal("expected live steer message projection")
	}
	liveTool, ok := entryModelMessage(toolEntry)
	if !ok {
		t.Fatal("expected live tool message projection")
	}
	reloaded := modelHistory([]sessions.Entry{userEntry, assistantEntry, toolEntry})
	if len(reloaded) != 3 {
		t.Fatalf("reloaded=%+v", reloaded)
	}
	if !reflect.DeepEqual(liveSteer, reloaded[0]) {
		t.Fatalf("live steer mismatch:\nlive=%#v\nhist=%#v", liveSteer, reloaded[0])
	}
	if !reflect.DeepEqual(liveTool, reloaded[2]) {
		t.Fatalf("live tool mismatch:\nlive=%#v\nhist=%#v", liveTool, reloaded[2])
	}
	if liveSteer["content"] != "[2026-11-12T23:59:58+08:00]\n补充一条约束" {
		t.Fatalf("unexpected steer content: %v", liveSteer["content"])
	}
	if liveTool["content"] != "[2026-11-12T16:02:05+00:00]\nexit 0" {
		t.Fatalf("unexpected tool content: %v", liveTool["content"])
	}
}
