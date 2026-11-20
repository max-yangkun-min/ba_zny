package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/plan"
)

// StartClaim locks the history before claiming the Redis lease. A reclaimed
// delivery belongs to a lost runner, while a new resume is a planned handoff.
// A nil handle means the delivery was already finished or was interrupted.
func (r Redis) StartClaim(ctx context.Context, workspace, runnerID string, limit int, claim PendingRun, spec json.RawMessage, prepare ...func(context.Context, []sessions.Entry) error) (*RunHandle, error) {
	if claim.Request.RunID == "" || claim.Request.UserID == "" || (claim.Request.Kind != "start" && claim.Request.Kind != "resume" && claim.Request.Kind != "recover") {
		return nil, errors.New("run identifiers and start or resume kind are required")
	}
	writer, err := (HistoryWrites{Workspace: workspace, Queue: r}).Open(ctx, claim.Request.SessionID)
	if err != nil {
		return nil, err
	}
	entries, err := writer.Entries()
	if err != nil {
		writer.Close()
		return nil, err
	}
	started, ended := runState(entries, claim.Request.RunID)
	if ended && !started {
		if err := writer.Close(); err != nil {
			return nil, err
		}
		return nil, r.AckRun(ctx, claim.ID)
	}
	step := lastStepEnd(entries, claim.Request.RunID)
	if claim.Request.NotificationID != "" && !started && waitingForAnswer(entries) {
		if err := writer.Close(); err != nil {
			return nil, err
		}
		return nil, r.AckRun(ctx, claim.ID)
	}
	if claim.Request.NotificationID != "" && !started && backgroundInputPresent(entries, claim.Request.NotificationID) {
		task, readErr := ReadBackgroundTask(workspace, claim.Request.SessionID, claim.Request.BackgroundTaskID)
		if readErr != nil {
			writer.Close()
			return nil, readErr
		}
		if claim.Request.RunID != BackgroundRunID(task) || claim.Request.UserID != task.UserID ||
			claim.Request.NotificationID != BackgroundNotificationID(task) {
			writer.Close()
			return nil, errors.New("background run does not match notification")
		}
		if err := MarkBackgroundNotified(workspace, task); err != nil {
			writer.Close()
			return nil, err
		}
		if err := writer.Close(); err != nil {
			return nil, err
		}
		return nil, r.AckRun(ctx, claim.ID)
	}
	if err = r.PruneDeadLease(ctx, claim.Request.SessionID); err != nil {
		writer.Close()
		return nil, err
	}
	if claim.Reclaimed {
		if err = interruptLostCompaction(ctx, writer, entries, claim.Request.RunID); err != nil {
			writer.Close()
			return nil, err
		}
	}
	if claim.Request.NotificationID != "" && started && claim.Request.Kind != "recover" {
		_, appendErr := appendBackgroundInput(ctx, writer, workspace, claim.Request)
		if appendErr != nil {
			return nil, r.failStartedBackground(ctx, writer, claim)
		}
		if err := writer.Close(); err != nil {
			return nil, err
		}
		return nil, r.AckRun(ctx, claim.ID)
	}
	var duplicate, interrupt, rewound bool
	switch claim.Request.Kind {
	case "start":
		duplicate = started && !claim.Reclaimed
		interrupt = started && claim.Reclaimed
	case "recover":
		var high uint64
		for _, entry := range entries {
			high = max(high, entry.LogSeq)
		}
		latest := sessions.ActiveBusinessRun(sessions.HistoryFromEntries(entries))
		var active string
		if latest != nil {
			_ = json.Unmarshal(latest.Extra["run_id"], &active)
		}
		duplicate = ended || !started || latest == nil || latest.Kind != "run_start" || active != claim.Request.RunID || high != claim.Request.HandoffLogSeq
	case "resume":
		kind, seq := lastControl(entries, claim.Request.RunID)
		atHandoff := kind == "step_end" && seq == claim.Request.HandoffLogSeq
		duplicate = !atHandoff
		interrupt = atHandoff && claim.Reclaimed
		rewound = atHandoff && !interrupt && step != nil && step.BranchTip != "" &&
			!onActiveBranch(entries, step.BranchTip)
	}
	if ended || duplicate || interrupt || rewound {
		if !ended && (interrupt || rewound) {
			reason := "runner_lost"
			if rewound {
				reason = "user_stop"
			}
			record, _ := sessions.RunEndEntry(claim.Request.RunID, sessions.RunOutcome{Status: "interrupted", FinishReason: reason, CompactionRun: manualRunStarted(entries, claim.Request.RunID)})
			if claim.Request.EconomicalCompaction {
				record.Extra["economical_compaction"] = json.RawMessage(`true`)
			}
			if _, err = writer.Append(ctx, record); err != nil {
				writer.Close()
				return nil, err
			}
		}
		closeErr := writer.Close()
		if closeErr != nil {
			return nil, closeErr
		}
		return nil, r.AckRun(ctx, claim.ID)
	}
	var approval []sessions.Entry
	if claim.Request.Kind == "start" && !started {
		var consumed bool
		approval, consumed, err = approvalRecords(entries, claim.Request.Input, claim.Request.RunID)
		if err != nil && !errors.Is(err, plan.ErrStaleDraft) {
			_ = writer.Close()
			return nil, err
		}
		if consumed || err != nil {
			reason := "plan_already_approved"
			if err != nil {
				reason = "plan_changed"
			}
			if _, err := writer.Append(ctx, rejectedRunEntry(claim.Request, reason)); err != nil {
				_ = writer.Close()
				return nil, err
			}
			if err := writer.Close(); err != nil {
				return nil, err
			}
			return nil, r.AckRun(ctx, claim.ID)
		}
	}
	if expected := claim.Request.ExpectedAdmissionLogSeq; expected != nil && *expected != sessions.AdmissionLogSeq(sessions.HistoryFromEntries(entries)) {
		receipt := rejectedRunEntry(claim.Request, "busy")
		if _, err := writer.Append(ctx, receipt); err != nil {
			_ = writer.Close()
			return nil, err
		}
		if err := writer.Close(); err != nil {
			return nil, err
		}
		return nil, r.AckRun(ctx, claim.ID)
	}
	if claim.Request.Kind == "resume" && !started {
		writer.Close()
		return nil, errors.New("resume requires run_start in history")
	}
	// Resolve the one recovery snapshot before lease acquisition, durable
	// recovery markers or ACK. A missing blob must leave the claim recoverable.
	frozen := spec
	for _, entry := range entries {
		var id string
		_ = json.Unmarshal(entry.Extra["run_id"], &id)
		if entry.Kind == "run_start" && id == claim.Request.RunID {
			frozen, err = sessions.ResolveRunSpec(workspace, claim.Request.SessionID, entry)
			if err != nil {
				writer.Close()
				return nil, err
			}
		}
	}
	var record sessions.Entry
	if claim.Request.Kind == "start" {
		if len(approval) > 0 {
			var fields map[string]json.RawMessage
			if err = json.Unmarshal(spec, &fields); err != nil || fields == nil {
				_ = writer.Close()
				return nil, errors.New("invalid frozen approval run spec")
			}
			fields["branch_tip"] = quoted(approval[len(approval)-1].ID)
			frozen, err = json.Marshal(fields)
			if err != nil {
				_ = writer.Close()
				return nil, err
			}
			spec = frozen
		}
		record, err = sessions.RunStartEntry(claim.Request.RunID, spec)
		if err == nil && claim.Request.Input != nil && claim.Request.Input.StartReason == "manual-compaction" {
			record.Extra["compaction_run"] = json.RawMessage(`true`)
		}
		if err == nil && claim.Request.EconomicalCompaction {
			record.Extra["economical_compaction"] = json.RawMessage(`true`)
		}
		if err == nil && (claim.Request.EconomicalCompaction || string(record.Extra["compaction_run"]) == "true") {
			record.ParentID = sessions.HistoryFromEntries(entries).ActiveBranch
		}
		if err != nil {
			writer.Close()
			return nil, err
		}
	}
	if err = r.Heartbeat(ctx, runnerID); err != nil {
		writer.Close()
		return nil, err
	}
	lease := Lease{Redis: r, SessionID: claim.Request.SessionID, RunnerID: runnerID, UserID: claim.Request.UserID}
	if err = lease.Acquire(ctx, limit); err != nil {
		writer.Close()
		return nil, err
	}
	transferred := false
	defer func() {
		if !transferred {
			_ = writer.Close()
			cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			defer cancel()
			_ = lease.Release(cleanupCtx)
		}
	}()
	for _, ready := range prepare {
		if err = ready(ctx, entries); err != nil {
			return nil, err
		}
	}
	if claim.Request.Kind == "start" {
		record.Extra["recovery_request"], _ = json.Marshal(claim.Request)
		if len(approval) > 0 {
			record.Extra["approved_request_id"] = quoted(claim.Request.Input.ClientRequestID)
		}
		if claim.Request.ModelRecoveryFrom != "" {
			record.Extra["model_recovery_from"] = quoted(claim.Request.ModelRecoveryFrom)
		}
		if _, err = writer.AppendImagesBatch(ctx, append([]sessions.Entry{record}, approval...)); err != nil {
			return nil, err
		}
		if claim.Request.NotificationID != "" {
			if _, err = appendBackgroundInput(ctx, writer, workspace, claim.Request); err != nil {
				return nil, r.failStartedBackground(ctx, writer, claim)
			}
		}
	}
	if claim.Request.Kind == "recover" {
		if _, err := writer.Append(ctx, sessions.Entry{Kind: "run_recovered", Extra: map[string]json.RawMessage{"run_id": quoted(claim.Request.RunID)}}); err != nil {
			return nil, err
		}
	}
	// Economic maintenance does not change the business running row. Retain
	// its original pending claim so a dead owner is reclaimed, never replayed.
	if !claim.Request.EconomicalCompaction {
		_ = r.AckRun(ctx, claim.ID)
	}
	transferred = true
	handle := &RunHandle{writer: writer, lease: lease, RunSpec: frozen, ResumeFrom: step, runID: claim.Request.RunID, claimID: claim.ID, Recovering: claim.Request.Kind == "recover", economicalCompaction: claim.Request.EconomicalCompaction}
	if input := claim.Request.Input; input != nil && input.StartReason == "pack-event" {
		handle.packEvent, handle.requestID = input.PackEvent, input.ClientRequestID
	}
	return handle, nil
}

// ReadResume reads the planned boundary without taking ownership. StartClaim
// rechecks HandoffLogSeq under the lock after all server queries have succeeded.
func ReadResume(workspace string, claim PendingRun) (json.RawMessage, *sessions.StepBoundary, error) {
	history, err := sessions.ReadRootHistoryAt(workspace, claim.Request.SessionID)
	if err != nil {
		return nil, nil, err
	}
	kind, seq := lastControl(history.Entries, claim.Request.RunID)
	if kind != "step_end" || seq != claim.Request.HandoffLogSeq {
		return nil, nil, nil
	}
	for _, entry := range history.Entries {
		var id string
		_ = json.Unmarshal(entry.Extra["run_id"], &id)
		if entry.Kind == "run_start" && id == claim.Request.RunID {
			spec, err := sessions.ResolveRunSpec(workspace, claim.Request.SessionID, entry)
			return spec, lastStepEnd(history.Entries, id), err
		}
	}
	return nil, nil, errors.New("resume requires run_start in history")
}

func onActiveBranch(entries []sessions.Entry, id string) bool {
	for _, entry := range sessions.HistoryFromEntries(entries).ActiveBranchEntries() {
		if entry.ID == id {
			return true
		}
	}
	return false
}

func interruptLostCompaction(ctx context.Context, writer *sessions.Writer, entries []sessions.Entry, runID string) error {
	terminal := make(map[string]bool)
	for index := len(entries) - 1; index >= 0; index-- {
		entry := entries[index]
		if entry.Kind != "compaction" && entry.Kind != "tool_result_archive" {
			continue
		}
		var data map[string]any
		if json.Unmarshal(entry.Extra["data"], &data) != nil {
			continue
		}
		id, _ := data["compaction_id"].(string)
		if id == "" {
			continue
		}
		if data["status"] != "streaming" {
			terminal[id] = true
			continue
		}
		var owner string
		_ = json.Unmarshal(entry.Extra["run_id"], &owner)
		if owner != runID || terminal[id] {
			continue
		}
		data["status"] = "interrupted"
		data["reason"] = "runner_lost"
		entry.LogSeq = 0
		entry.Extra["data"], _ = json.Marshal(data)
		_, err := writer.Append(ctx, entry)
		return err
	}
	return nil
}

func waitingForAnswer(entries []sessions.Entry) bool {
	latest := sessions.ActiveBusinessRun(sessions.HistoryFromEntries(entries))
	return latest != nil && sessions.BusinessRunStatus(*latest) == "waiting_for_input"
}

func (r Redis) failStartedBackground(ctx context.Context, writer *sessions.Writer, claim PendingRun) error {
	end, err := sessions.RunEndEntry(claim.Request.RunID,
		sessions.RunOutcome{Status: "failed", FinishReason: "background_notification_unavailable"})
	if err == nil {
		_, err = writer.Append(ctx, end)
	}
	closeErr := writer.Close()
	if err != nil {
		return errors.Join(err, closeErr)
	}
	if closeErr != nil {
		return closeErr
	}
	return r.AckRun(ctx, claim.ID)
}
func quoted(s string) json.RawMessage { raw, _ := json.Marshal(s); return raw }

// FailClaim records a rejected delivery under the same history lock as normal
// runs, then acknowledges it. A transient write failure leaves it recoverable.
func (r Redis) FailClaim(ctx context.Context, workspace string, claim PendingRun, reason string) error {
	writer, err := (HistoryWrites{Workspace: workspace, Queue: r}).Open(ctx, claim.Request.SessionID)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return r.AckRun(ctx, claim.ID)
		}
		return err
	}
	defer writer.Close()
	entries, err := writer.Entries()
	if err != nil {
		return err
	}
	started, ended := runState(entries, claim.Request.RunID)
	manualRequest := claim.Request.Input != nil && claim.Request.Input.StartReason == "manual-compaction"
	if !ended && !started && manualRequest {
		if _, err := writer.Append(ctx, rejectedRunEntry(claim.Request, reason)); err != nil {
			return err
		}
	} else if !ended {
		if !started {
			spec, _ := json.Marshal(map[string]string{"session_id": claim.Request.SessionID, "user_id": claim.Request.UserID})
			start, err := sessions.RunStartEntry(claim.Request.RunID, spec)
			if err != nil {
				return err
			}
			if _, err = writer.Append(ctx, start); err != nil {
				return err
			}
		}
		end, err := sessions.RunEndEntry(claim.Request.RunID, sessions.RunOutcome{
			Status: "failed", FinishReason: reason, CompactionRun: manualRunStarted(entries, claim.Request.RunID),
		})
		if err != nil {
			return err
		}
		if claim.Request.EconomicalCompaction {
			end.Extra["economical_compaction"] = json.RawMessage(`true`)
		}
		if _, err = writer.Append(ctx, end); err != nil {
			return err
		}
	}
	if err := writer.Close(); err != nil {
		return err
	}
	return r.AckRun(ctx, claim.ID)
}

func manualRunStarted(entries []sessions.Entry, id string) bool {
	for _, entry := range sessions.EntriesAfterImport(entries) {
		if entry.Kind != "run_start" {
			continue
		}
		var runID string
		_ = json.Unmarshal(entry.Extra["run_id"], &runID)
		if runID != id {
			continue
		}
		var spec struct {
			StartReason string `json:"start_reason"`
		}
		_ = json.Unmarshal(entry.Extra["run_spec"], &spec)
		return spec.StartReason == "manual-compaction"
	}
	return false
}

func rejectedRunEntry(request RunRequest, reason string) sessions.Entry {
	entry := sessions.Entry{Kind: "run_rejected", Timestamp: time.Now().UTC().Format(time.RFC3339Nano), Extra: map[string]json.RawMessage{
		"run_id": quoted(request.RunID), "reason": quoted(reason),
	}}
	if request.OriginSocketID != "" {
		entry.Extra["origin_socket_id"] = quoted(request.OriginSocketID)
	}
	if request.Input != nil {
		if request.Input.StartReason != "" {
			entry.Extra["start_reason"] = quoted(request.Input.StartReason)
		}
		if request.Input.ClientRequestID != "" {
			entry.Extra["client_request_id"] = quoted(request.Input.ClientRequestID)
		}
		if request.Input.CommandID != "" {
			entry.Extra["command_id"] = quoted(request.Input.CommandID)
		}
		if request.Input.Headless != nil {
			entry.Extra["headless"], _ = json.Marshal(*request.Input.Headless)
		}
	}
	return entry
}

func runState(entries []sessions.Entry, id string) (bool, bool) {
	var started, ended bool
	for _, e := range sessions.EntriesAfterImport(entries) {
		var runID string
		_ = json.Unmarshal(e.Extra["run_id"], &runID)
		if runID != id {
			continue
		}
		if e.Kind == "run_start" {
			started = true
		}
		if e.Kind == "run_end" || e.Kind == "run_rejected" {
			ended = true
		}
	}
	return started, ended
}

func lastControl(entries []sessions.Entry, id string) (string, uint64) {
	var kind string
	var seq uint64
	for _, e := range sessions.EntriesAfterImport(entries) {
		if e.Kind != "step_start" && e.Kind != "step_end" && e.Kind != "run_end" && e.Kind != "run_recovered" {
			continue
		}
		var runID string
		_ = json.Unmarshal(e.Extra["run_id"], &runID)
		if runID == id {
			kind, seq = e.Kind, e.LogSeq
		}
	}
	return kind, seq
}
func lastStepEnd(entries []sessions.Entry, id string) *sessions.StepBoundary {
	var last *sessions.StepBoundary
	for _, e := range sessions.EntriesAfterImport(entries) {
		if e.Kind != "step_end" {
			continue
		}
		var step sessions.StepBoundary
		data, err := json.Marshal(e.Extra)
		if err == nil && json.Unmarshal(data, &step) == nil && step.RunID == id {
			last = &step
		}
	}
	return last
}

func (h *RunHandle) End(ctx context.Context, status, reason string) error {
	return h.EndWithOutcome(ctx, sessions.RunOutcome{Status: status, FinishReason: reason})
}

func (h *RunHandle) EndWithOutcome(ctx context.Context, outcome sessions.RunOutcome) error {
	if err := h.AppendEnd(ctx, outcome); err != nil {
		return errors.Join(err, h.Close(ctx))
	}
	_ = h.Close(ctx)
	return nil
}

// AppendEnd persists run_end while retaining the session lock, allowing the
// caller to finish automatic compaction before another run can start.
func (h *RunHandle) AppendEnd(ctx context.Context, outcome sessions.RunOutcome) error {
	if h == nil {
		return errors.New("run handle is nil")
	}
	if outcome.Status == "" {
		return fmt.Errorf("run status is required")
	}
	entries, err := h.Entries()
	if err != nil {
		return err
	}
	outcome = completeOutcome(entries, h.runID, outcome, time.Now())
	record, err := sessions.RunEndEntry(h.runID, outcome)
	if err != nil {
		return err
	}
	var spec struct {
		StartReason string `json:"start_reason"`
		Headless    bool   `json:"headless"`
	}
	_ = json.Unmarshal(h.RunSpec, &spec)
	scope := "chat"
	if spec.Headless || outcome.CompactionRun {
		scope = "internal"
	}
	state := outcome.Status
	if state == "waiting_for_input" {
		state = "paused"
	}
	data, _ := json.Marshal(map[string]any{"timestamp": record.Timestamp, "run_id": h.runID,
		"scope": scope, "start_reason": spec.StartReason, "status": state})
	record.Extra["data"] = data
	if h.economicalCompaction {
		record.Extra["economical_compaction"] = json.RawMessage(`true`)
	}
	_, err = h.Append(ctx, record)
	return err
}
