package server

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

var ErrNoPendingQuestion = errors.New("no matching pending question")
var ErrOldChildQuestion = errors.New("上一次等待确认的问题状态已失效，请重新发起该步骤后再继续。")

// SubmitRunnerAnswer is the server-side write-then-deliver half of an answer.
// The writer closes before delivery so the new runner can acquire the lock.
// Retrying is safe independently at the write and delivery boundaries.
func SubmitRunnerAnswer(ctx context.Context, workspace string, queue runner.Redis, sessionID, userID, toolCallID string, answer map[string]any) (string, error) {

	resumeOnRestart := true
	prepared, err := PrepareRunnerAnswer(ctx, workspace, queue, sessionID, userID, toolCallID, answer, "", &resumeOnRestart)
	if err != nil {
		return "", err
	}
	text, _ := answer["answer"].(string)
	message, _ := json.Marshal(text)
	_, err = queue.SubmitRun(ctx, runner.RunRequest{SessionID: sessionID, UserID: userID, RunID: prepared.RunID,
		ExpectedAdmissionLogSeq: &prepared.AdmissionLogSeq,
		Kind:                    "start", Input: &runner.ChatInput{Message: message, BranchTip: prepared.BranchTip, StartReason: "ask-user-resume"}})
	return prepared.RunID, err
}

// AnswerReceptionMeta carries the frozen client/server reception timestamp and
// timezone to persist alongside a durable ask_user_answer record.
type AnswerReceptionMeta struct {
	ClientRequestID string
	ReceivedAt      string
	TimeZone        string
}

// PreparedRunnerAnswer is the immutable receipt of the answer append. The
// follow-up submission must not reuse the client's pre-answer branch tip.
type PreparedRunnerAnswer struct {
	RunID           string `json:"run_id"`
	BranchTip       string `json:"branch_tip"`
	AdmissionLogSeq uint64 `json:"admission_log_seq"`
	ReceivedAt      string `json:"received_at,omitempty"`
	TimeZone        string `json:"time_zone,omitempty"`
}

// PrepareRunnerAnswer owns the durable append only. The Python facade then
// registers an explicit business owner, if any, and submits the full input and
// encrypted runtime secrets using this run ID. Only interactive answers opt in
// to startup delivery; owned answers retain their business cancellation policy.
func PrepareRunnerAnswer(ctx context.Context, workspace string, queue runner.Redis, sessionID, userID, toolCallID string, answer map[string]any, requestedRunID string, resumeOnRestart *bool) (PreparedRunnerAnswer, error) {
	return PrepareRunnerAnswerWithMeta(ctx, workspace, queue, sessionID, userID, toolCallID, answer, requestedRunID, resumeOnRestart, AnswerReceptionMeta{})
}

func PrepareRunnerAnswerWithMeta(ctx context.Context, workspace string, queue runner.Redis, sessionID, userID, toolCallID string, answer map[string]any, requestedRunID string, resumeOnRestart *bool, meta AnswerReceptionMeta) (PreparedRunnerAnswer, error) {
	if sessionID == "" || userID == "" || toolCallID == "" {
		return PreparedRunnerAnswer{}, errors.New("answer identifiers are required")
	}
	if answerID, _ := answer["tool_call_id"].(string); answerID != toolCallID {
		return PreparedRunnerAnswer{}, errors.New("answer tool_call_id does not match")
	}
	writer, err := (runner.HistoryWrites{Workspace: workspace, Queue: queue}).Open(ctx, sessionID)
	if err != nil {
		return PreparedRunnerAnswer{}, err
	}
	history, err := sessions.ReadRootHistoryAt(workspace, sessionID)
	if err != nil {
		writer.Close()
		return PreparedRunnerAnswer{}, err
	}
	entries := sessions.AnswerBranchEntries(history)
	boundary := sessions.ImportBoundaryLogSeq(history)
	var runID, answerTip, savedReceivedAt, savedTimeZone string
	var answerLogSeq uint64
	for i := len(entries) - 1; i >= 0; i-- {
		entry := entries[i]
		if entry.Kind != "ask_user_answer" || entry.LogSeq <= boundary {
			continue
		}
		var recorded map[string]any
		_ = json.Unmarshal(entry.Extra["data"], &recorded)
		if recorded["tool_call_id"] == toolCallID {
			if meta.ClientRequestID != "" {
				var priorRequest string
				_ = json.Unmarshal(entry.Extra["client_request_id"], &priorRequest)
				if priorRequest != meta.ClientRequestID {
					writer.Close()
					return PreparedRunnerAnswer{}, ErrNoPendingQuestion
				}
			}
			var savedRunID string
			_ = json.Unmarshal(entry.Extra["run_id"], &savedRunID)
			if savedRunID != "" {
				_ = json.Unmarshal(entry.Extra["received_at"], &savedReceivedAt)
				_ = json.Unmarshal(entry.Extra["time_zone"], &savedTimeZone)
				runID, answerTip, answerLogSeq = savedRunID, entry.ID, entry.LogSeq
				break
			}
		}
	}
	if runID != "" && hasRunStartOnBranch(history, runID, entries) {
		writer.Close()
		return PreparedRunnerAnswer{
			RunID: runID, BranchTip: answerTip, AdmissionLogSeq: answerLogSeq,
			ReceivedAt: savedReceivedAt, TimeZone: savedTimeZone,
		}, nil
	}
	if runID == "" {
		var pending *sessions.PendingQuestion
		for _, question := range sessions.PendingQuestions(history) {
			if question.ToolCallID == toolCallID {
				pending = &question
				break
			}
		}
		if pending == nil {
			writer.Close()
			return PreparedRunnerAnswer{}, ErrNoPendingQuestion
		}
		if pending.Legacy {
			writer.Close()
			return PreparedRunnerAnswer{}, ErrOldChildQuestion
		}
		if pending.Answered {
			writer.Close()
			return PreparedRunnerAnswer{}, ErrNoPendingQuestion
		}
		data, err := json.Marshal(answer)
		if err != nil {
			writer.Close()
			return PreparedRunnerAnswer{}, err
		}
		var nonce [16]byte
		if _, err := rand.Read(nonce[:]); err != nil {
			writer.Close()
			return PreparedRunnerAnswer{}, err
		}
		answerID := "answer-" + hex.EncodeToString(nonce[:])
		runID = requestedRunID
		if runID == "" {
			runID = answerRunID(toolCallID, answerID)
		}
		var parent string
		for i := len(entries) - 1; i >= 0; i-- {
			if entries[i].ID != "" {
				parent = entries[i].ID
				break
			}
		}
		savedReceivedAt = strings.TrimSpace(meta.ReceivedAt)
		savedTimeZone = strings.TrimSpace(meta.TimeZone)
		extra := map[string]json.RawMessage{"data": data, "run_id": mustJSON(runID)}
		if meta.ClientRequestID != "" {
			extra["client_request_id"] = mustJSON(meta.ClientRequestID)
		}
		if resumeOnRestart != nil {
			extra["resume_on_restart"], _ = json.Marshal(*resumeOnRestart)
		}
		if savedReceivedAt != "" {
			extra["received_at"] = mustJSON(savedReceivedAt)
		}
		if savedTimeZone != "" {
			extra["time_zone"] = mustJSON(savedTimeZone)
		}
		written, err := writer.Append(ctx, sessions.Entry{Kind: "ask_user_answer", ID: answerID,
			ParentID: parent, LoopName: pending.LoopName, Extra: extra})
		if err != nil {
			writer.Close()
			return PreparedRunnerAnswer{}, err
		}
		answerTip, answerLogSeq = written.ID, written.LogSeq
	}
	if err := writer.Close(); err != nil {
		return PreparedRunnerAnswer{}, err
	}
	return PreparedRunnerAnswer{
		RunID: runID, BranchTip: answerTip, AdmissionLogSeq: answerLogSeq,
		ReceivedAt: savedReceivedAt, TimeZone: savedTimeZone,
	}, nil
}

func answerRunID(toolCallID, answerID string) string {
	digest := sha256.Sum256([]byte(toolCallID + "\x00" + answerID))
	return "answer-" + hex.EncodeToString(digest[:16])
}

func mustJSON(value string) json.RawMessage { raw, _ := json.Marshal(value); return raw }

func hasRunStartOnBranch(history sessions.History, runID string, active []sessions.Entry) bool {
	activeIDs := make(map[string]bool)
	var answerSeq uint64
	for _, entry := range active {
		if entry.ID != "" {
			activeIDs[entry.ID] = true
		}
		var id string
		_ = json.Unmarshal(entry.Extra["run_id"], &id)
		if entry.Kind == "ask_user_answer" && id == runID {
			answerSeq = entry.LogSeq
		}
	}
	for _, entry := range history.Entries {
		if entry.Kind != "run_start" {
			continue
		}
		var id string
		_ = json.Unmarshal(entry.Extra["run_id"], &id)
		var spec struct {
			BranchTip string `json:"branch_tip"`
		}
		_ = json.Unmarshal(entry.Extra["run_spec"], &spec)
		if id == runID && answerSeq > 0 && entry.LogSeq > answerSeq && activeIDs[spec.BranchTip] {
			return true
		}
	}
	return false
}

// RecoverRunnerAnswer resubmits interactive answers with no matching run_start.
// Unclassified records retain the legacy deterministic-ID rule; owned or
// malformed classifications never opt into startup delivery.
func RecoverRunnerAnswer(ctx context.Context, workspace string, queue runner.Redis, sessionID, userID string) (int, error) {
	history, err := sessions.ReadAnswerHistory(ctx, workspace, sessionID)
	if err != nil {
		return 0, err
	}
	count := 0
	entries := history.ActiveBranchEntries()
	sort.SliceStable(entries, func(i, j int) bool { return entries[i].LogSeq < entries[j].LogSeq })
	activeIDs := make(map[string]bool, len(entries))
	for _, entry := range entries {
		if entry.ID != "" {
			activeIDs[entry.ID] = true
		}
	}
	starts := make(map[string]uint64)
	for _, entry := range history.Entries {
		if entry.Kind != "run_start" {
			continue
		}
		var id string
		var spec struct {
			BranchTip string `json:"branch_tip"`
		}
		_ = json.Unmarshal(entry.Extra["run_id"], &id)
		_ = json.Unmarshal(entry.Extra["run_spec"], &spec)
		if activeIDs[spec.BranchTip] {
			starts[id] = max(starts[id], entry.LogSeq)
		}
	}
	boundary := sessions.ImportBoundaryLogSeq(history)
	for _, entry := range entries {
		if entry.Kind != "ask_user_answer" || entry.LogSeq <= boundary {
			continue
		}
		var runID string
		_ = json.Unmarshal(entry.Extra["run_id"], &runID)
		if runID == "" {
			continue
		}
		var answer map[string]any
		if json.Unmarshal(entry.Extra["data"], &answer) != nil {
			return count, fmt.Errorf("invalid answer record for %s", sessionID)
		}
		toolCallID, _ := answer["tool_call_id"].(string)
		if toolCallID == "" || starts[runID] > entry.LogSeq {
			continue
		}
		if raw, exists := entry.Extra["resume_on_restart"]; exists {
			var resumeOnRestart bool
			if json.Unmarshal(raw, &resumeOnRestart) != nil || !resumeOnRestart {
				continue
			}
		} else if runID != answerRunID(toolCallID, entry.ID) {
			continue
		}
		text, _ := answer["answer"].(string)
		message, _ := json.Marshal(text)
		var receivedAt, timeZone string
		_ = json.Unmarshal(entry.Extra["received_at"], &receivedAt)
		_ = json.Unmarshal(entry.Extra["time_zone"], &timeZone)
		if _, err := queue.SubmitRun(ctx, runner.RunRequest{SessionID: sessionID, UserID: userID, RunID: runID,
			ExpectedAdmissionLogSeq: &entry.LogSeq,
			Kind:                    "start", Input: &runner.ChatInput{
				Message: message, BranchTip: entry.ID, StartReason: "ask-user-resume",
				ReceivedAt: receivedAt, TimeZone: timeZone,
			}}); err != nil {
			return count, err
		}
		count++
	}
	return count, nil
}
