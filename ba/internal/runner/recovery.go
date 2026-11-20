package runner

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

type RecoveryAction string

const (
	RecoveryNone     RecoveryAction = "none"
	RecoveryContinue RecoveryAction = "continue"
	RecoveryStop     RecoveryAction = "stop"
	RecoveryWait     RecoveryAction = "wait"
)

// RecoveryIntent is derived only from durable controls. It never dispatches a
// historical tool; unknown tool outcomes are supplied to the agent as context.
func RecoveryIntent(history sessions.History) RecoveryAction {
	latest := sessions.ActiveBusinessRun(history)
	if latest == nil || latest.Kind != "run_start" {
		return RecoveryNone
	}
	var runID string
	_ = json.Unmarshal(latest.Extra["run_id"], &runID)
	for _, entry := range history.Entries {
		var id string
		_ = json.Unmarshal(entry.Extra["run_id"], &id)
		if entry.LogSeq > latest.LogSeq && entry.Kind == "run_command" && id == runID {
			return RecoveryStop
		}
	}
	if RecoveryPause(history) != nil {
		return RecoveryWait
	}
	return RecoveryContinue
}

// A pause must survive a crash between the question and run_end. Normal answer
// validation still uses PendingQuestions after the recovered run commits its end.
func RecoveryPause(history sessions.History) map[string]any {
	start := sessions.ActiveBusinessRun(history)
	if start == nil || start.Kind != "run_start" {
		return nil
	}
	answers, ended := map[string]bool{}, map[string]bool{}
	for _, entry := range history.Entries {
		if entry.LogSeq <= start.LogSeq {
			continue
		}
		if entry.Kind == "loop_ended" {
			ended[entry.LoopName] = true
		}
		if entry.Kind == "ask_user_answer" {
			var data struct {
				Call string `json:"tool_call_id"`
			}
			_ = json.Unmarshal(entry.Extra["data"], &data)
			answers[data.Call] = true
		}
	}
	active := map[string]bool{}
	for _, entry := range history.ActiveBranchEntries() {
		active[entry.ID] = true
	}
	for _, entry := range history.Entries {
		if entry.LogSeq <= start.LogSeq {
			continue
		}
		var pause map[string]any
		if entry.Kind == "child_pause" {
			var data struct {
				Loop  string         `json:"child_loop_name"`
				Pause map[string]any `json:"pause_tool_data"`
			}
			var anchor string
			_ = json.Unmarshal(entry.Extra["parent_tip"], &anchor)
			_ = json.Unmarshal(entry.Extra["data"], &data)
			if ended[data.Loop] || (anchor != "" && !active[anchor]) {
				continue
			}
			pause = data.Pause
		} else if entry.Kind == "message" && active[entry.ID] {
			var message struct {
				Pause map[string]any `json:"_pause_tool_data"`
			}
			_ = json.Unmarshal(entry.Message, &message)
			pause = message.Pause
		}
		id, _ := pause["tool_call_id"].(string)
		if id != "" && !answers[id] {
			return pause
		}
	}
	return nil
}

func RecoveryRequest(history sessions.History) (RunRequest, error) {
	latest := sessions.ActiveBusinessRun(history)
	if latest == nil || latest.Kind != "run_start" {
		return RunRequest{}, errors.New("no unfinished run")
	}
	var request RunRequest
	if err := json.Unmarshal(latest.Extra["recovery_request"], &request); err != nil {
		return request, errors.New("run has no durable recovery input")
	}
	var runID string
	_ = json.Unmarshal(latest.Extra["run_id"], &runID)
	if request.RunID != runID || request.SessionID == "" || request.UserID == "" {
		return request, errors.New("invalid recovery identity")
	}
	request.Kind = "recover"
	request.ExpectedAdmissionLogSeq = nil
	for _, entry := range history.Entries {
		request.HandoffLogSeq = max(request.HandoffLogSeq, entry.LogSeq)
	}
	return request, nil
}

func (r Redis) SubmitRecovery(ctx context.Context, history sessions.History) error {
	request, err := RecoveryRequest(history)
	if err != nil {
		return err
	}
	_, err = r.SubmitRun(ctx, request)
	return err
}
