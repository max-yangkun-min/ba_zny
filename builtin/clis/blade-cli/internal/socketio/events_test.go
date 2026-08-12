package socketio

import "testing"

func TestDecodeControlEvents(t *testing.T) {
	tests := []struct {
		payload string
		name    string
		status  string
		message string
	}{
		{`["chat:start",{"session_id":"s1"}]`, "chat:start", "", ""},
		{`["chat:end",{"session_id":"s1","status":"completed"}]`, "chat:end", "completed", ""},
		{`["chat:error",{"session_id":"s1","message":"failed"}]`, "chat:error", "", "failed"},
		{`["system:error",{"session_id":"s1","message":"denied"}]`, "system:error", "", "denied"},
	}
	for _, test := range tests {
		event, err := decodeEvent(test.payload)
		if err != nil {
			t.Fatal(err)
		}
		if event.Name != test.name || event.SessionID != "s1" || event.Status != test.status || event.Message != test.message {
			t.Fatalf("event = %#v", event)
		}
	}
}
