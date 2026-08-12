package socketio

import (
	"encoding/json"
	"fmt"
)

type Event struct {
	Name      string
	SessionID string
	Status    string
	Message   string
	Data      map[string]any
}

func decodeEvent(payload string) (Event, error) {
	var values []json.RawMessage
	if err := json.Unmarshal([]byte(payload), &values); err != nil {
		return Event{}, fmt.Errorf("decode Socket.IO event: %w", err)
	}
	if len(values) == 0 {
		return Event{}, fmt.Errorf("Socket.IO event has no name")
	}
	var event Event
	if err := json.Unmarshal(values[0], &event.Name); err != nil || event.Name == "" {
		return Event{}, fmt.Errorf("Socket.IO event has invalid name")
	}
	if len(values) > 1 && string(values[1]) != "null" {
		if err := json.Unmarshal(values[1], &event.Data); err != nil {
			return Event{}, fmt.Errorf("decode Socket.IO event %q payload: %w", event.Name, err)
		}
	}
	event.SessionID, _ = event.Data["session_id"].(string)
	event.Status, _ = event.Data["status"].(string)
	event.Message, _ = event.Data["message"].(string)
	return event, nil
}

func decodeAck(payload string) (map[string]any, error) {
	var values []json.RawMessage
	if err := json.Unmarshal([]byte(payload), &values); err != nil {
		return nil, fmt.Errorf("decode Socket.IO ack: %w", err)
	}
	if len(values) == 0 || string(values[0]) == "null" {
		return map[string]any{}, nil
	}
	var result map[string]any
	if err := json.Unmarshal(values[0], &result); err != nil {
		return nil, fmt.Errorf("decode Socket.IO ack payload: %w", err)
	}
	return result, nil
}
