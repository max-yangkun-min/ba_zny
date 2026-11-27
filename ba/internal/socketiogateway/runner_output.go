package socketiogateway

import (
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
)

// event_format selects an existing subscription's output shape, not SDK access.
// Old raw clients cannot unwrap durable records or consume turn:snapshot.
type runnerOutput struct {
	format string
	resume bool
}

type runnerPacket struct {
	event string
	data  map[string]any
}

func outputObject(value any) map[string]any {
	if object, ok := value.(map[string]any); ok {
		return object
	}
	data, err := json.Marshal(value)
	if err != nil {
		return nil
	}
	var object map[string]any
	_ = json.Unmarshal(data, &object)
	return object
}

func outputEvents(value any) []map[string]any {
	switch events := value.(type) {
	case []map[string]any:
		return events
	case []any:
		result := make([]map[string]any, 0, len(events))
		for _, event := range events {
			if object := outputObject(event); object != nil {
				result = append(result, object)
			}
		}
		return result
	}
	return nil
}

func runnerPackets(id string, events []map[string]any, replayed bool, output runnerOutput) []runnerPacket {
	packets := []runnerPacket{}
	pending := []map[string]any{}
	flush := func() {
		if len(pending) == 0 {
			return
		}
		for _, frame := range splitRunnerEvents(pending) {
			packets = append(packets, runnerPacket{"turn:events", map[string]any{"session_id": id, "events": frame, "replayed": replayed}})
		}
		pending = nil
	}
	if output.format == "log" {
		for _, frame := range splitRunnerEvents(events) {
			packets = append(packets, runnerPacket{"turn:events", map[string]any{"session_id": id, "events": frame, "replayed": replayed}})
		}
		return packets
	}
	standalone := func(event string, payload map[string]any) {
		flush()
		copy := make(map[string]any, len(payload)+2)
		for key, value := range payload {
			copy[key] = value
		}
		copy["session_id"], copy["replayed"] = id, replayed
		packets = append(packets, runnerPacket{event, copy})
	}
	var appendEvent func(map[string]any)
	appendEvent = func(event map[string]any) {
		kind, _ := event["type"].(string)
		payload := outputObject(event["payload"])
		switch kind {
		case "log:record", "log:delta":
			for _, nested := range outputEvents(payload["events"]) {
				appendEvent(nested)
			}
		case "log:notification":
			if nested := outputObject(payload["event"]); nested != nil {
				appendEvent(nested)
			}
		case "log:retract":
			// Initial subscription replay always starts with log:retract. Old raw
			// SDKs handle session:rewind by calling setActiveSession -> subscribe,
			// which would create an infinite subscribe <-> rewind loop if emitted
			// during replay. Live retracts still trigger a single REST reload.
			if !replayed {
				standalone("session:rewind", map[string]any{"checkpoint_id": ""})
			}
		case "turn:snapshot":
			if raw, err := json.Marshal(payload["turn"]); err == nil && string(raw) != "null" {
				var turn map[string]any
				if json.Unmarshal(raw, &turn) != nil {
					return
				}
				for _, block := range outputEvents(turn["blocks"]) {
					if block["type"] == "plan_update" {
						legacy := projections.PlanStatusCompatibility(block["content"])
						block["type"], block["content"] = "plan_status", legacy
						standalone("task:updated", map[string]any{"tasks": projections.LegacyPlanTasks(legacy)})
					}
				}
				standalone("turn:end", turn)
			}
		case "chat:start", "chat:end":
			// An initial headless subscription must not finish on an older run.
			// Reconnects explicitly request resume and need the missed terminal.
			if !replayed || output.resume {
				standalone(kind, payload)
			}
		case "system:error", "task:updated", "artifact:created", "artifact:updated":
			standalone(kind, payload)
		default:
			pending = append(pending, event)
		}
	}
	for _, event := range events {
		appendEvent(event)
	}
	flush()
	return packets
}
