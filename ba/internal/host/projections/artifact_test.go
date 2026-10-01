package projections

import (
	"reflect"
	"testing"
)

func TestArtifactUsesCommittedToolMessageOnLiveAndHistory(t *testing.T) {
	artifact := map[string]any{"file_path": "reports/report.csv", "content_type": "text/csv", "title": "report.csv", "content": "a,b\n1,2\n"}
	for _, failed := range []bool{false, true} {
		message := map[string]any{"role": "tool", "name": "builtin:Write", "tool_call_id": "write-1", "_workspace_changed": true, "_changed_paths": []string{"reports/report.csv"}, "_artifact": artifact, "_error": failed}
		entry := map[string]any{"kind": "message", "id": "tool-result", "loop_name": "agent:child", "message": message}
		events := EventsFromRecord(entry)
		if failed {
			if len(events) != 0 {
				t.Fatalf("failed result events=%v", events)
			}
			continue
		}
		if len(events) != 2 || events[0].Type != "workspace:changed" || events[1].Type != "artifact:created" || events[1].Payload["loop_name"] != "agent:child" {
			t.Fatalf("history events=%v", events)
		}
		builder := NewBuilder(BuilderOptions{})
		live, err := builder.OnRecordWithError(entry)
		if err != nil || len(live.UIEvents) != 1 || !reflect.DeepEqual(live.UIEvents[0], events[1]) {
			t.Fatalf("live=%v error=%v history=%v", live.UIEvents, err, events)
		}
		if _, exists := artifact["durable"]; exists {
			t.Fatal("projection mutated stored artifact")
		}
	}
}
