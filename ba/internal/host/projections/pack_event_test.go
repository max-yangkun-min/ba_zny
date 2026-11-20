package projections

import (
	"reflect"
	"testing"
)

func TestPackEventSourceSurvivesLiveAndHistory(t *testing.T) {
	entry := map[string]any{"kind": "message", "id": "m1", "loop_name": "root", "message": map[string]any{"role": "user", "content": "法院传票", "_start_reason": "pack-event", "_pack_event": map[string]any{"pack": "cases", "title": "案件台", "event_id": "e1", "version": "1", "tag": "case:1234"}}}
	live := NewHistoryReducer(NewBuilder(BuilderOptions{}))
	err := live.Append([]map[string]any{entry}, nil)
	if err != nil {
		t.Fatal(err)
	}
	history, err := NewBuilder(BuilderOptions{}).ProjectHistory(HistoryInput{Entries: []map[string]any{entry}})
	if err != nil || len(history) != 1 {
		t.Fatal(history, err)
	}
	turn := history[0]
	if len(turn.Blocks) != 2 {
		t.Fatal(turn)
	}
	content := turn.Blocks[1].Content.(map[string]any)
	if content["notification_type"] != "pack:event" || content["title"] != "来自『案件台』的事件" {
		t.Fatal(content)
	}
	if got := live.Turns()[0]; !reflect.DeepEqual(got.Blocks, turn.Blocks) {
		t.Fatalf("live/history diverged: %+v / %+v", got, turn)
	}
}
