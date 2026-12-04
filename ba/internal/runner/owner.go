package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
	"github.com/blade-hq/blade-agent/ba/internal/runner/plan"
	"github.com/redis/go-redis/v9"
)

type claimSetupKey struct{}
type claimSetup struct {
	lifetime        context.Context
	chatStartDigest string
}

func WithClaimSetup(ctx, lifetime context.Context, chatStartDigest string) context.Context {
	return context.WithValue(ctx, claimSetupKey{}, claimSetup{lifetime, chatStartDigest})
}

var ErrAdmissionAck = errors.New("durable runner admission acknowledgment uncertain")

// StartClaim locks the history before claiming the Redis lease. A reclaimed
// delivery belongs to a lost runner, while a new resume is a planned handoff.
// A nil handle means the delivery was already finished or was interrupted.
func (r Redis) StartClaim(ctx context.Context, workspace, runnerID string, limit int, claim PendingRun, spec json.RawMessage, prepare ...func(context.Context, []sessions.Entry, *sessions.Writer) error) (*RunHandle, error) {
	if claim.Request.RunID == "" || claim.Request.UserID == "" || (claim.Request.Kind != "start" && claim.Request.Kind != "resume" && claim.Request.Kind != "recover") {
		return nil, errors.New("run identifiers and start or resume kind are required")
	}
	writer, err := (HistoryWrites{Workspace: workspace, Queue: r}).open(ctx, claim.Request.SessionID, true)
	if err != nil {
		return nil, err
	}
	startedEntries := time.Now()
	entries, err := writer.Entries()
	observability.Stage("admission_entries", time.Since(startedEntries))
	if err != nil {
		writer.Close()
		return nil, err
	}
	started, ended := runState(entries, claim.Request.RunID)
	if !ended {
		if start, ok := preLLMRejectedStart(entries, claim.Request.RunID); ok {
			if err := CompletePreLLMRejection(ctx, writer, start); err != nil {
				_ = writer.Close()
				return nil, err
			}
			ended = true
		}
	}
	if ended && !started {
		if err := writer.Close(); err != nil {
			return nil, err
		}
		return nil, r.ackPreparedClaim(ctx, claim)
	}
	step := lastStepEnd(entries, claim.Request.RunID)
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
		return nil, r.ackPreparedClaim(ctx, claim)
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
			return nil, r.ackPreparedClaim(ctx, claim)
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
		return nil, r.ackPreparedClaim(ctx, claim)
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
	setup, _ := ctx.Value(claimSetupKey{}).(claimSetup)
	if setup.lifetime == nil {
		setup.lifetime = ctx
	}
	lease := Lease{Redis: r, SessionID: claim.Request.SessionID, RunnerID: runnerID, UserID: claim.Request.UserID}
	acquired := time.Now()
	if err = lease.Acquire(ctx, limit); err != nil {
		writer.Close()
		return nil, err
	}
	ownerCtx, cancelOwner, stopLease := lease.keep(setup.lifetime, acquired)
	prepareCtx, cancelPrepare := context.WithCancelCause(ctx)
	stopForward := context.AfterFunc(ownerCtx, func() { cancelPrepare(context.Cause(ownerCtx)) })
	defer func() { stopForward(); cancelPrepare(nil) }()
	handle := &RunHandle{writer: writer, lease: lease, ownerCtx: ownerCtx, cancelOwner: cancelOwner, stopLease: stopLease,
		RunSpec: frozen, ResumeFrom: step, runID: claim.Request.RunID, claimID: claim.ID,
		Recovering: claim.Request.Kind == "recover", economicalCompaction: claim.Request.EconomicalCompaction}
	transferred, durable := false, false
	defer func() {
		if transferred {
			return
		}
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		if handle.leaseLost() {
			if durable {
				_ = handle.finishLeaseLost(cleanup, true)
			} else {
				_ = r.ReturnRun(cleanup, claim, runnerID)
			}
		}
		stopLease()
		_ = lease.Release(cleanup)
		_ = writer.Close()
	}()
	for _, ready := range prepare {
		if err = ready(prepareCtx, entries, writer); err != nil {
			if handle.leaseLost() {
				return nil, ErrLeaseLost
			}
			return nil, err
		}
	}
	if err := context.Cause(prepareCtx); err != nil {
		return nil, err
	}
	// Verify again after the ready callbacks, before the first durable write.
	if err := lease.renew(prepareCtx); err != nil {
		if errors.Is(err, ErrLeaseLost) {
			cancelOwner(ErrLeaseLost)
		}
		return nil, err
	}
	if err := context.Cause(prepareCtx); err != nil {
		return nil, err
	}
	if claim.Request.Kind == "start" {
		record.Extra["recovery_request"], _ = json.Marshal(claim.Request)
		if setup.chatStartDigest != "" {
			// An outstanding child question takes the child-continuation path.
			childContinuation := slices.ContainsFunc(sessions.PendingQuestions(sessions.HistoryFromEntries(entries)),
				func(question sessions.PendingQuestion) bool { return question.LoopName != "root" && !question.Legacy })
			if !childContinuation {
				record.Extra["chat_start_rules_digest"] = quoted(setup.chatStartDigest)
			}
		}
		if len(approval) > 0 {
			record.Extra["approved_request_id"] = quoted(claim.Request.Input.ClientRequestID)
		}
		if claim.Request.ModelRecoveryFrom != "" {
			record.Extra["model_recovery_from"] = quoted(claim.Request.ModelRecoveryFrom)
		}
		handle.runStart = writer.JournalEnd()
		if _, err = writer.AppendImagesBatch(prepareCtx, append([]sessions.Entry{record}, approval...)); err != nil {
			return nil, err
		}
	}
	if claim.Request.Kind == "recover" {
		if _, err := writer.Append(prepareCtx, sessions.Entry{Kind: "run_recovered", Extra: map[string]json.RawMessage{"run_id": quoted(claim.Request.RunID)}}); err != nil {
			return nil, err
		}
	}
	durable = true
	_ = r.clearPreparationBudget(ownerCtx, claim.Request.RunID)
	// Retain the delivery until BA can find the durable history without Redis notifications.
	if err := r.touchBeforeAck(ownerCtx, claim.Request.SessionID); err != nil {
		return nil, err
	}
	// Economic maintenance keeps its delivery pending until the durable end.
	if !claim.Request.EconomicalCompaction {
		ackCtx, cancelAck := context.WithTimeout(ownerCtx, time.Second)
		err = lease.ack(ackCtx, claim.ID)
		cancelAck()
		if err != nil && !errors.Is(err, ErrLeaseLost) && ownerCtx.Err() == nil {
			ackCtx, cancelAck = context.WithTimeout(ownerCtx, time.Second)
			err = lease.ack(ackCtx, claim.ID)
			cancelAck()
		}
		if errors.Is(err, ErrLeaseLost) || handle.leaseLost() {
			cancelOwner(ErrLeaseLost)
			return nil, ErrLeaseLost
		}
		if err != nil {
			return nil, errors.Join(ErrAdmissionAck, err)
		}
		handle.claimID = ""
	}
	transferred = true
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

func quoted(s string) json.RawMessage { raw, _ := json.Marshal(s); return raw }

// FailClaim records a rejected delivery under the same history lock as normal
// runs, then acknowledges it. A transient write failure leaves it recoverable.
func (r Redis) FailClaim(ctx context.Context, workspace string, claim PendingRun, reason string, messages ...string) error {
	writer, err := (HistoryWrites{Workspace: workspace, Queue: r}).Open(ctx, claim.Request.SessionID)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return r.ackPreparedClaim(ctx, claim)
		}
		return err
	}
	defer writer.Close()
	entries, err := writer.Entries()
	if err != nil {
		return err
	}
	started, ended := runState(entries, claim.Request.RunID)
	if !ended {
		switch start, partial := preLLMRejectedStart(entries, claim.Request.RunID); {
		case partial:
			err = CompletePreLLMRejection(ctx, writer, start)
		case !started && claim.Request.Input != nil && claim.Request.Input.StartReason == "manual-compaction":
			_, err = writer.Append(ctx, rejectedRunEntry(claim.Request, reason))
		case !started:
			message := "消息准备失败，请稍后重试。"
			if len(messages) > 0 && messages[0] != "" {
				message = messages[0]
			}
			spec, _ := json.Marshal(map[string]string{"session_id": claim.Request.SessionID, "user_id": claim.Request.UserID})
			start, startErr := sessions.RunStartEntry(claim.Request.RunID, spec)
			if startErr != nil {
				return startErr
			}
			start.Extra["pre_llm_rejected"] = json.RawMessage(`true`)
			start.Extra["error_code"] = quoted(reason)
			start.Extra["user_message"] = quoted(message)
			if input := claim.Request.Input; input != nil {
				start.Extra["client_request_id"] = quoted(input.ClientRequestID)
				start.Extra["start_reason"] = quoted(input.StartReason)
			}
			end, endErr := preLLMRejectedEnd(start)
			if endErr != nil {
				return endErr
			}
			_, err = writer.AppendBatch(ctx, []sessions.Entry{start, end})
		default:
			end, endErr := sessions.RunEndEntry(claim.Request.RunID, sessions.RunOutcome{
				Status: "failed", FinishReason: reason, CompactionRun: manualRunStarted(entries, claim.Request.RunID),
			})
			if endErr != nil {
				return endErr
			}
			if claim.Request.EconomicalCompaction {
				end.Extra["economical_compaction"] = json.RawMessage(`true`)
			}
			_, err = writer.Append(ctx, end)
		}
		if err != nil {
			return err
		}
	}
	return r.ackPreparedClaim(ctx, claim)
}

func preLLMRejectedStart(entries []sessions.Entry, runID string) (sessions.Entry, bool) {
	for _, entry := range sessions.EntriesAfterImport(entries) {
		if entry.Kind == "run_start" && string(entry.Extra["pre_llm_rejected"]) == "true" &&
			string(entry.Extra["run_id"]) == string(quoted(runID)) {
			return entry, true
		}
	}
	return sessions.Entry{}, false
}

func preLLMRejectedEnd(start sessions.Entry) (sessions.Entry, error) {
	var runID, code, message string
	_ = json.Unmarshal(start.Extra["run_id"], &runID)
	_ = json.Unmarshal(start.Extra["error_code"], &code)
	_ = json.Unmarshal(start.Extra["user_message"], &message)
	end, err := sessions.RunEndEntry(runID, sessions.RunOutcome{Status: "failed", FinishReason: code, Error: message})
	if err != nil {
		return end, err
	}
	for _, key := range []string{"pre_llm_rejected", "error_code", "user_message", "client_request_id"} {
		if field, ok := start.Extra[key]; ok {
			end.Extra[key] = field
		}
	}
	return end, nil
}

// CompletePreLLMRejection repairs the durable prefix while holding the history lock.
func CompletePreLLMRejection(ctx context.Context, writer *sessions.Writer, start sessions.Entry) error {
	end, err := preLLMRejectedEnd(start)
	if err != nil {
		return err
	}
	_, err = writer.Append(ctx, end)
	return err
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
func (h *RunHandle) readRunState() (bool, bool, error) {
	entries, err := h.Entries()
	if err != nil {
		return false, false, err
	}
	started, ended := runState(entries, h.runID)
	kind, _ := lastControl(entries, h.runID)
	return started, ended && (kind == "run_end" || !started), nil
}

func (h *RunHandle) finishLeaseLost(ctx context.Context, requirePending bool) error {
	if requirePending {
		if h.claimID == "" {
			return nil
		}
		pending, err := h.lease.Redis.Client.XPendingExt(ctx, &redis.XPendingExtArgs{
			Stream: h.lease.Redis.pendingRuns(), Group: runnerGroup, Start: h.claimID, End: h.claimID,
			Count: 1, Consumer: h.lease.RunnerID,
		}).Result()
		if err != nil || len(pending) == 0 {
			return err
		}
	}
	_, ended, err := h.readRunState()
	if err != nil {
		return err
	}
	if !ended {
		entries, err := h.Entries()
		if err != nil {
			return err
		}
		if err := h.appendEnd(ctx, sessions.RunOutcome{Status: "interrupted", FinishReason: "lease_lost",
			CompactionRun: manualRunStarted(entries, h.runID)}); err != nil {
			return err
		}
	}
	if h.claimID != "" {
		if err := h.lease.Redis.touchBeforeAck(ctx, h.lease.SessionID); err != nil {
			return err
		}
		err = ackPendingForConsumer.Run(ctx, h.lease.Redis.Client, []string{h.lease.Redis.pendingRuns()}, runnerGroup, h.claimID, h.lease.RunnerID).Err()
		if err == nil {
			h.claimID = ""
		}
	}
	return err
}

func (h *RunHandle) AppendEnd(ctx context.Context, outcome sessions.RunOutcome) error {
	if h == nil {
		return errors.New("run handle is nil")
	}
	lost := h.leaseLost()
	if !lost && h.cancelOwner != nil {
		lost = errors.Is(h.lease.renew(context.WithoutCancel(ctx)), ErrLeaseLost)
		if lost {
			h.cancelOwner(ErrLeaseLost)
		}
	}
	if lost {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		return h.finishLeaseLost(cleanup, false)
	}
	return h.appendEnd(ctx, outcome)
}

func (h *RunHandle) appendEnd(ctx context.Context, outcome sessions.RunOutcome) error {
	if outcome.Status == "" {
		return fmt.Errorf("run status is required")
	}
	if h == nil || h.writer == nil {
		return errors.New("session is not owned")
	}
	entries, err := h.writer.EntriesSince(context.WithoutCancel(ctx), h.runStart)
	if err != nil {
		return err
	}
	outcome = completeOutcome(entries, h.runID, outcome, time.Now())
	outcome.Output, err = h.writer.ResolveToolResult(outcome.Output)
	if err != nil {
		return err
	}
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
	_, err = h.writer.Append(ctx, record)
	return err
}
