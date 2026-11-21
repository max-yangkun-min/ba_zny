package sessions

import "encoding/json"

// InputSource is attached to an ordinary queued input by a service-owned
// producer. EventID remains attached to the message across admission/retries.
type InputSource struct {
	Kind        string `json:"source_kind"`
	EventID     string `json:"event_id"`
	SessionID   string `json:"source_session_id,omitempty"`
	ExecutionID string `json:"source_execution_id,omitempty"`
	RequestID   string `json:"source_request_id,omitempty"`
	Status      string `json:"status,omitempty"`
	ProjectID   int64  `json:"project_id,omitempty"`
	TaskID      string `json:"task_id,omitempty"`
	Nonce       string `json:"nonce,omitempty"`

	// Carry the existing background event snapshot through the same receipt.
	BackgroundTask json.RawMessage `json:"background_task,omitempty"`
}

func (source *InputSource) WriteTo(extra map[string]json.RawMessage) {
	if source == nil {
		return
	}
	identity := *source
	identity.BackgroundTask = nil
	if len(source.BackgroundTask) > 0 {
		extra["background_tasks"], _ = json.Marshal([]json.RawMessage{source.BackgroundTask})
	}
	raw, _ := json.Marshal(identity)
	extra["input_source"] = raw
	extra["event_id"], _ = json.Marshal(source.EventID)
}
