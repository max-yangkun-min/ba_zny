package loop

import (
	"encoding/json"
	"fmt"
	"reflect"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestTimestampProjectionKeepsImagePositions(t *testing.T) {
	for _, role := range []string{"user", "tool"} {
		for _, count := range []int{1, 2} {
			t.Run(fmt.Sprintf("%s/%d", role, count), func(t *testing.T) {
				content := []any{}
				oldIndices, wantIndices := []int{}, []int{}
				for i := 0; i < count; i++ {
					content = append(content,
						map[string]any{"type": "text", "text": fmt.Sprintf("image %d", i)},
						map[string]any{"type": "image_url", "image_url": map[string]any{"url": fmt.Sprintf("https://example.test/%d.png", i)}},
					)
					oldIndices = append(oldIndices, i*2+1)
					wantIndices = append(wantIndices, i*2+2)
				}
				message := map[string]any{"role": role, "content": content, "_image_part_indices": oldIndices}
				if role == "tool" {
					message["tool_call_id"] = "read-image"
				}
				raw, _ := json.Marshal(message)
				entry := sessions.Entry{ID: "image-entry", Kind: "message", Timestamp: "2026-11-12T16:02:00Z", Message: raw,
					Extra: map[string]json.RawMessage{
						"received_at": json.RawMessage(`"2026-11-12T23:59:58+08:00"`),
						"time_zone":   json.RawMessage(`"Asia/Shanghai"`),
					},
				}
				original, _ := json.Marshal(entry)
				live, ok := entryModelMessage(entry)
				if !ok {
					t.Fatal("missing live projection")
				}
				entries := []sessions.Entry{entry}
				if role == "tool" {
					entries = append([]sessions.Entry{{Kind: "message", Message: json.RawMessage(`{"role":"assistant","content":"","tool_calls":[{"id":"read-image"}]}`)}}, entries...)
				}
				history := modelHistory(entries)
				if !reflect.DeepEqual(live, history[len(history)-1]) {
					t.Fatalf("live/history mismatch: live=%#v history=%#v", live, history)
				}
				parts := live["content"].([]any)
				if !reflect.DeepEqual(parts[0], map[string]any{"type": "text", "text": "[2026-11-12T23:59:58+08:00]"}) || !reflect.DeepEqual(parts[1:], content) {
					t.Fatalf("unexpected projected content: %#v", parts)
				}
				if !reflect.DeepEqual(live["_image_part_indices"], wantIndices) {
					t.Fatalf("indices=%v want=%v", live["_image_part_indices"], wantIndices)
				}
				entry.Message, _ = json.Marshal(live)
				again, _ := entryModelMessage(entry)
				if !reflect.DeepEqual(again["content"], live["content"]) || !reflect.DeepEqual(again["_image_part_indices"], wantIndices) {
					t.Fatalf("reprojection changed message: %#v", again)
				}
				entry.Message = raw
				after, _ := json.Marshal(entry)
				if string(after) != string(original) {
					t.Fatal("source entry mutated")
				}
			})
		}
	}
}
