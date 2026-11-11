package sessions

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"unicode/utf8"
)

// ReadRequestEvidenceAt requires an existing, complete root journal. Unlike
// display/live readers it must never skip damage and infer non-consumption.
func ReadRequestEvidenceAt(workspace, sessionID, requestID string) (RequestEvidence, error) {
	result := RequestEvidence{RequestID: requestID, Status: "not_found"}
	if err := validateHistorySessionID(sessionID); err != nil {
		return result, err
	}
	root, err := openSessionHistoryRoot(workspace, sessionID)
	if err != nil {
		return result, err
	}
	defer root.Close()
	f, err := root.Open("session.jsonl")
	if err != nil {
		return result, err
	}
	defer f.Close()
	body, err := io.ReadAll(f)
	if err != nil {
		return result, err
	}
	if len(body) == 0 || body[len(body)-1] != '\n' || !utf8.Valid(body) {
		return result, errors.New("request history is incomplete")
	}
	readRecord := false
	for _, line := range bytes.Split(body[:len(body)-1], []byte{'\n'}) {
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		var e Entry
		if err := json.Unmarshal(line, &e); err != nil {
			return result, err
		}
		if !readRecord && (e.Kind != "session_header" || e.ID != sessionID) {
			return result, errors.New("request history has no valid session header")
		}
		readRecord = true
		if e.Kind == "" {
			return result, errors.New("request history record has no kind")
		}
		if e.Kind != "message" {
			continue
		}
		var message struct {
			Role string `json:"role"`
		}
		if err := json.Unmarshal(e.Message, &message); err != nil {
			return result, err
		}
		if message.Role == "" {
			return result, errors.New("request history message has no role")
		}
		if message.Role != "user" {
			continue
		}
		var id string
		raw, exists := e.Extra["client_request_id"]
		// Old unrelated inputs do not describe this request.
		if !exists {
			continue
		}
		if err := json.Unmarshal(raw, &id); err != nil {
			return result, err
		}
		if id != requestID {
			continue
		}
		var run string
		_ = json.Unmarshal(e.Extra["input_run_id"], &run)
		if run == "" || e.ID == "" || result.Status == "unknown" || result.ExecutionID != "" && result.ExecutionID != run {
			result.Status = "unknown"
			result.Reason = "request_identity_incomplete_or_conflicting"
			result.ExecutionID = ""
		} else {
			result.Status = "consumed"
			result.ExecutionID = run
		}
	}
	if !readRecord {
		return result, errors.New("request history has no records")
	}
	return result, nil
}

type RequestEvidence struct {
	RequestID   string `json:"requestId"`
	Status      string `json:"status"`
	ExecutionID string `json:"executionId,omitempty"`
	Reason      string `json:"reason,omitempty"`
}
