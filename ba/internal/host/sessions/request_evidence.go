package sessions

import (
	"bytes"
	"encoding/json"
	"errors"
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
	body, err := readAll(f)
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
		// Validate the entire record, but do not allocate frozen run specs or
		// unrelated tool metadata merely to recover one input's identity.
		var fields struct {
			LogSeq         json.RawMessage `json:"log_seq"`
			Kind           json.RawMessage `json:"kind"`
			Boundary       bool            `json:"import_boundary"`
			ID             json.RawMessage `json:"id"`
			Message        json.RawMessage `json:"message"`
			RequestID      json.RawMessage `json:"client_request_id"`
			RunID          json.RawMessage `json:"input_run_id"`
			PreLLMRejected bool            `json:"pre_llm_rejected"`
			Outcome        string          `json:"status"`
			Execution      json.RawMessage `json:"run_id"`
			Approval       string          `json:"approved_request_id"`
		}
		if err := json.Unmarshal(line, &fields); err != nil {
			return result, err
		}
		if err := validateStoredLogSeq(fields.LogSeq); err != nil {
			return result, err
		}
		var e Entry
		_ = json.Unmarshal(fields.Kind, &e.Kind)
		_ = json.Unmarshal(fields.ID, &e.ID)
		e.Message = fields.Message

		if !readRecord && (e.Kind != "session_header" || e.ID != sessionID) {
			return result, errors.New("request history has no valid session header")
		}
		readRecord = true
		if e.Kind == "" {
			return result, errors.New("request history record has no kind")
		}
		if e.Kind == "truncate" && fields.Boundary {
			result = RequestEvidence{RequestID: requestID, Status: "not_found"}
		}
		isApproval := e.Kind == "plan_update" && fields.Approval != "" && fields.Approval == requestID
		isRejection := e.Kind == "run_end" && fields.PreLLMRejected && fields.Outcome == "failed"
		if e.Kind != "message" && !isApproval && !isRejection {
			continue
		}
		var message struct {
			Role string `json:"role"`
		}
		if e.Kind == "message" {
			if err := json.Unmarshal(e.Message, &message); err != nil {
				return result, err
			}
			if message.Role == "" {
				return result, errors.New("request history message has no role")
			}
			if message.Role != "user" {
				continue
			}
		}
		var id string
		raw, exists := fields.RequestID, len(fields.RequestID) > 0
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
		if isRejection {
			_ = json.Unmarshal(fields.Execution, &run)
		} else {
			_ = json.Unmarshal(fields.RunID, &run)
		}
		if run == "" || (!isRejection && e.ID == "") || result.Status == "unknown" || result.ExecutionID != "" && result.ExecutionID != run {
			result.Status = "unknown"
			result.Reason = "request_identity_incomplete_or_conflicting"
			result.ExecutionID = ""
			result.PreLLMRejected = false
		} else {
			result.Status = "consumed"
			result.ExecutionID = run
			result.PreLLMRejected = result.PreLLMRejected || isRejection
		}
	}
	if !readRecord {
		return result, errors.New("request history has no records")
	}
	return result, nil
}

type RequestEvidence struct {
	PreLLMRejected bool   `json:"pre_llm_rejected,omitempty"`
	RequestID      string `json:"requestId"`
	Status         string `json:"status"`
	ExecutionID    string `json:"executionId,omitempty"`
	Reason         string `json:"reason,omitempty"`
}
