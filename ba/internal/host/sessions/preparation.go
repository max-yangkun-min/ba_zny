package sessions

import (
	"encoding/json"
	"errors"
	"time"
)

const SandboxCapacityCode = "sandbox_capacity_unavailable"

// PreparationError describes an unconsumed input. It is neither a run terminal
// nor permission to replay the input under a new identity.
type PreparationError struct {
	RequestID string `json:"requestId"`
	RunID     string `json:"runId"`
	Code      string `json:"code"`
	Message   string `json:"message"`
}

func PreparationIssue(requestID, runID, code string) *PreparationError {
	if requestID == "" || runID == "" || code != SandboxCapacityCode {
		return nil
	}
	return &PreparationError{RequestID: requestID, RunID: runID, Code: code,
		Message: "当前无法分配执行环境，请联系管理员检查沙盒容量。输入已保留，正在等待恢复。"}
}

func PreparationFromEntry(entry Entry) *PreparationError {
	var requestID, runID, code string
	_ = json.Unmarshal(entry.Extra["client_request_id"], &requestID)
	_ = json.Unmarshal(entry.Extra["run_id"], &runID)
	_ = json.Unmarshal(entry.Extra["code"], &code)
	return PreparationIssue(requestID, runID, code)
}

func RunPreparationEntry(requestID, runID, code string) (Entry, error) {
	if PreparationIssue(requestID, runID, code) == nil {
		return Entry{}, errors.New("invalid run preparation issue")
	}
	entry, err := controlEntry("run_preparation", struct {
		RequestID string `json:"client_request_id"`
		RunID     string `json:"run_id"`
		Code      string `json:"code"`
	}{requestID, runID, code})
	entry.Timestamp = time.Now().UTC().Format(time.RFC3339Nano)
	return entry, err
}
