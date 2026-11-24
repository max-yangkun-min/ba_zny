package sessions

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strings"
	"unicode/utf8"
)

type requestEvidenceIndex struct {
	version                  messageVersion
	offset                   int64
	readRecord               bool
	requests                 map[string]RequestEvidence
	lastSeq, epoch, boundary uint64
}

// ReadRequestEvidenceAt requires an existing, complete root journal.
func ReadRequestEvidenceAt(workspace, sessionID, requestID string) (RequestEvidence, error) {
	return ReadRequestEvidenceContextAt(context.Background(), workspace, sessionID, requestID)
}

func ReadRequestEvidenceContextAt(ctx context.Context, workspace, sessionID, requestID string) (RequestEvidence, error) {
	missing := RequestEvidence{RequestID: requestID, Status: "not_found"}
	if err := validateHistorySessionID(sessionID); err != nil {
		return missing, err
	}
	for attempt := 0; ; attempt++ {
		var index *requestEvidenceIndex
		err := withMessageJournal(ctx, workspace, sessionID, func(_ *os.File, _ historyOpenFunc, version messageVersion) error {
			var err error
			index, err = readRequestEvidenceIndex(ctx, workspace, sessionID, version)
			return err
		})
		if ctx.Err() != nil {
			return missing, ctx.Err()
		}
		if errors.Is(err, ErrPathChanged) && attempt < 2 {
			continue
		}
		if err != nil {
			return missing, err
		}
		if index == nil {
			return missing, os.ErrNotExist
		}
		if result, ok := index.requests[requestID]; ok {
			return result, nil
		}
		return missing, nil
	}
}

func readRequestEvidenceIndex(ctx context.Context, workspace, id string, version messageVersion) (*requestEvidenceIndex, error) {
	index := &requestEvidenceIndex{version: version, requests: make(map[string]RequestEvidence)}
	scanErr := ErrPathChanged
	err := withMessageJournal(ctx, workspace, id, func(f *os.File, _ historyOpenFunc, current messageVersion) error {
		if versionIncludes(current, version) {
			scanErr = index.scan(ctx, f, id)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	// Reopen to detect replacement as well as truncation during the scan.
	// A failed or changing snapshot cannot provide request evidence.
	stable := false
	err = withMessageJournal(ctx, workspace, id, func(_ *os.File, _ historyOpenFunc, current messageVersion) error {
		stable = current == version || scanErr == nil && versionIncludes(current, version)
		return nil
	})
	if err != nil {
		return nil, err
	}
	if !stable {
		return nil, ErrPathChanged
	}
	if scanErr != nil {
		return nil, scanErr
	}
	return index, ctx.Err()
}

func (index *requestEvidenceIndex) scan(ctx context.Context, f *os.File, sessionID string) error {
	incomplete := errors.New("request history is incomplete")
	if index.version.size == 0 {
		return incomplete
	}
	var end [1]byte
	if _, err := f.ReadAt(end[:], index.version.size-1); err != nil {
		if errors.Is(err, io.EOF) {
			return ErrPathChanged
		}
		return err
	}
	if end[0] != '\n' {
		return incomplete
	}
	// Share only buffered line framing with the message reader. Every byte in
	// this snapshot must pass the evidence reader's stricter validation.
	err := scanJournalLines(ctx, f, index.offset, index.version.size, 0, func(line []byte, _ messagePosition) error {
		if line[len(line)-1] != '\n' || !utf8.Valid(line) {
			return incomplete
		}
		return index.addRecord(line, sessionID)
	})
	if err != nil {
		return err
	}
	if !index.readRecord {
		return errors.New("request history has no records")
	}
	index.offset = index.version.size
	return nil
}

func (index *requestEvidenceIndex) addRecord(line []byte, sessionID string) error {
	if len(bytes.TrimSpace(line)) == 0 {
		return nil
	}
	var fields struct {
		LogSeq         json.RawMessage `json:"log_seq"`
		Kind           json.RawMessage `json:"kind"`
		Epoch          json.RawMessage `json:"epoch"`
		Boundary       bool            `json:"import_boundary"`
		ID             json.RawMessage `json:"id"`
		Message        evidenceMessage `json:"message"`
		RequestID      json.RawMessage `json:"client_request_id"`
		RunID          json.RawMessage `json:"input_run_id"`
		PreLLMRejected bool            `json:"pre_llm_rejected"`
		Outcome        string          `json:"status"`
		Execution      json.RawMessage `json:"run_id"`
		Approval       string          `json:"approved_request_id"`
	}
	if err := json.Unmarshal(line, &fields); err != nil {
		return err
	}
	if err := validateStoredLogSeq(fields.LogSeq); err != nil {
		return err
	}
	var kind, recordID string
	_ = json.Unmarshal(fields.Kind, &kind)
	_ = json.Unmarshal(fields.ID, &recordID)
	if !index.readRecord && (kind != "session_header" || recordID != sessionID) {
		return errors.New("request history has no valid session header")
	}
	index.readRecord = true
	if kind == "" {
		return errors.New("request history record has no kind")
	}
	var seq uint64
	_ = json.Unmarshal(fields.LogSeq, &seq)
	index.lastSeq = max(index.lastSeq, seq)
	if kind == "truncate" {
		var epoch uint64
		_ = json.Unmarshal(fields.Epoch, &epoch)
		index.epoch = max(index.epoch, epoch)
		if fields.Boundary {
			index.requests = make(map[string]RequestEvidence)
			index.boundary = seq
		}
	}
	rejected := kind == "run_end" && fields.PreLLMRejected && fields.Outcome == "failed"
	switch {
	case kind == "message":
		if fields.Message.err != nil {
			return fields.Message.err
		}
		if fields.Message.Role == "" {
			return errors.New("request history message has no role")
		}
		if fields.Message.Role != "user" {
			return nil
		}
	case rejected, kind == "plan_update" && fields.Approval != "":
	default:
		return nil
	}
	if len(fields.RequestID) == 0 {
		return nil
	}
	var id string
	if err := json.Unmarshal(fields.RequestID, &id); err != nil {
		return err
	}
	if id == "" || (kind == "plan_update" && fields.Approval != id) {
		return nil
	}
	var run string
	if rejected {
		_ = json.Unmarshal(fields.Execution, &run)
	} else {
		_ = json.Unmarshal(fields.RunID, &run)
	}

	result := index.requests[id]
	result.RequestID = id
	if run == "" || (!rejected && recordID == "") || result.Status == "unknown" || result.ExecutionID != "" && result.ExecutionID != run {
		result.Status = "unknown"
		result.Reason = "request_identity_incomplete_or_conflicting"
		result.ExecutionID = ""
		result.PreLLMRejected = false
	} else {
		result.Status = "consumed"
		result.ExecutionID = run
		result.PreLLMRejected = result.PreLLMRejected || rejected
	}
	index.requests[id] = result
	return nil
}

// Keep only the role while decoding the line. Defer errors until the kind
// is known, since other record kinds do not have a message contract.
type evidenceMessage struct {
	Role string `json:"role"`
	err  error
}

func (m *evidenceMessage) UnmarshalJSON(raw []byte) error {
	m.Role, m.err = "", nil
	if len(raw) > 0 && raw[0] == '{' {
		fields, duplicate := objectFieldViews(raw)
		for key := range fields {
			if key != "role" && strings.EqualFold(key, "role") {
				duplicate = true
				break
			}
		}
		if !duplicate {
			if role := fields["role"]; len(role) != 0 {
				m.err = json.Unmarshal(role, &m.Role)
			}
			return nil
		}
	}
	// Preserve encoding/json's case aliases and duplicate-field behavior.
	var message struct {
		Role string `json:"role"`
	}
	m.err = json.Unmarshal(raw, &message)
	m.Role = message.Role
	return nil
}

type RequestEvidence struct {
	PreLLMRejected bool   `json:"pre_llm_rejected,omitempty"`
	RequestID      string `json:"requestId"`
	Status         string `json:"status"`
	ExecutionID    string `json:"executionId,omitempty"`
	Reason         string `json:"reason,omitempty"`
}
