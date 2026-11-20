package runner

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/plan"
)

func (input ChatInput) ValidatePlanApproval() error {
	a := input.ApprovePlan
	if a == nil {
		return nil
	}
	if a.PlanID == "" || a.Revision < 1 || a.ExpectedBranchTip == "" || input.ClientRequestID == "" ||
		input.ModeOverride != "executing" || input.BranchTip != "" || (len(input.WhatIf) > 0 && string(input.WhatIf) != "null") {
		return errors.New("批准计划需要计划版本、当前分支和请求编号，且必须单独发起")
	}
	return nil
}

// approvalRecords runs while StartClaim holds the history writer. The request
// receipt lives on the approved snapshot and survives rewinds and reconnects.
func approvalRecords(entries []sessions.Entry, input *ChatInput, runID string) ([]sessions.Entry, bool, error) {
	if input == nil || input.ApprovePlan == nil {
		return nil, false, nil
	}
	if err := input.ValidatePlanApproval(); err != nil {
		return nil, false, err
	}
	for _, entry := range sessions.EntriesAfterImport(entries) {
		var requestID string
		if entry.Kind == "run_start" && json.Unmarshal(entry.Extra["approved_request_id"], &requestID) == nil && requestID == input.ClientRequestID {
			return nil, true, nil
		}
	}
	history := sessions.HistoryFromEntries(entries)
	if current := sessions.ActiveBusinessRun(history); current != nil && sessions.BusinessRunStatus(*current) == "waiting_for_input" && !sessions.LegacyPlanningPause(history) {
		return nil, false, plan.ErrStaleDraft
	}
	approval := input.ApprovePlan
	if history.ActiveBranch != approval.ExpectedBranchTip {
		return nil, false, plan.ErrStaleDraft
	}
	branch := history.ActiveBranchEntries()
	doc, err := plan.ApproveDraft(plan.ActivePlanFromRecords(branch), approval.PlanID, approval.Revision)
	if err != nil {
		return nil, false, err
	}
	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		return nil, false, err
	}
	id := hex.EncodeToString(random[:])
	mode := sessions.ModeChangeEntry(sessions.BranchMode(branch), "executing")
	mode.ID, mode.ParentID = "mode-"+id, history.ActiveBranch
	update := plan.UpdateEntry(doc)
	update.ID, update.ParentID = "plan-"+id, mode.ID
	update.Extra["approved_request_id"] = quoted(input.ClientRequestID)
	update.Extra["client_request_id"] = quoted(input.ClientRequestID)
	update.Extra["input_run_id"] = quoted(runID)
	update.Extra["run_id"] = quoted(runID)
	if input.CommandID != "" {
		update.Extra["command_id"] = quoted(input.CommandID)
	}
	return []sessions.Entry{mode, update}, false, nil
}
