package socketiogateway

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestRunnerEventsSplitBelowMessageLimit(t *testing.T) {
	events := []map[string]any{}
	for i := 0; i < 8; i++ {
		events = append(events, map[string]any{"type": "log:record", "log_seq": i + 1, "payload": map[string]any{"events": []any{}, "kind": "message", "padding": strings.Repeat("x", 200<<10)}})
	}
	frames := splitRunnerEvents(events)
	if len(frames) != 4 {
		t.Fatalf("frames=%d", len(frames))
	}
	total := 0
	for _, frame := range frames {
		raw, err := json.Marshal(frame)
		if err != nil {
			t.Fatal(err)
		}
		if len(raw) > maxRunnerMessageBytes {
			t.Fatalf("frame=%d bytes", len(raw))
		}
		total += len(frame)
		for i, event := range frame {
			if want := total - len(frame) + i + 1; event["log_seq"] != want {
				t.Fatalf("log_seq=%v, want %d", event["log_seq"], want)
			}
		}
	}
	if total != len(events) {
		t.Fatalf("events=%d, want %d", total, len(events))
	}
}

func TestRunnerEventsSplitPreservesEmptyBatch(t *testing.T) {
	for _, events := range [][]map[string]any{nil, {}} {
		frames := splitRunnerEvents(events)
		if len(frames) != 1 || len(frames[0]) != 0 || (frames[0] == nil) != (events == nil) {
			t.Fatalf("split empty batch %#v into %#v", events, frames)
		}
	}
}

func BenchmarkSplitRunnerEventsLongReplay(b *testing.B) {
	const eventCount = 16384
	padding := strings.Repeat("x", 4<<10)
	events := make([]map[string]any, eventCount)
	for i := range events {
		events[i] = map[string]any{"type": "log:record", "log_seq": i + 1, "payload": padding}
	}
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		splitRunnerEvents(events)
	}
}

func TestRunnerEventSplitNeverBreaksOneEvent(t *testing.T) {
	events := []map[string]any{
		{"type": "turn:events", "payload": strings.Repeat("x", maxRunnerMessageBytes+1)},
		{"type": "log:record", "log_seq": 1},
	}
	frames := splitRunnerEvents(events)
	if len(frames) != 2 || len(frames[0]) != 1 || len(frames[1]) != 1 {
		t.Fatalf("frames=%v", frames)
	}
}
