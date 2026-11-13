package loop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/compaction"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
	"github.com/blade-hq/blade-agent/ba/internal/runner/plan"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
)

func (r *runState) planSnapshot() map[string]string {
	files, ok := r.tool.(plan.Files)
	if !ok || r.spec.Mode != "executing" {
		return nil
	}
	return plan.Snapshot(r.ctx, files)
}

func (r *runState) endRun(outcome sessions.RunOutcome) error {
	if _, _, err := r.drainInputs(); err != nil {
		return err
	}
	if err := r.review.finalize(); err != nil {
		return err
	}
	outcome.PlanStatuses = r.planSnapshot()
	finished := r.handle
	r.handle = nil
	return r.endOwned(r.ctx, finished, outcome)
}

// Only economic idle compaction needs a queue read. The owner lock already
// excludes another execution; pending inputs belong to the durable SQL queue.
func (r *runState) idleCompactionAllowed() bool {
	if r.spec.CompactionPreference != "economical" {
		return true
	}
	reader, ok := r.e.Server.(interface {
		CanCompactIdle(context.Context, serverapi.Lookup, string, string) (bool, error)
	})
	if !ok {
		return false
	}
	entries, err := r.handle.Entries()
	if err != nil {
		return false
	}
	// A reliable leader remains claimed until the dispatcher observes run_end.
	// Exempt it only after the journal proves its actual user-input consumption.
	consumedRequest := ""
	runID, requestID := r.claim.Request.RunID, r.spec.ClientRequestID
	if r.claim.Request.EconomicalCompaction {
		business := sessions.ActiveBusinessRun(sessions.HistoryFromEntries(entries))
		if business != nil && business.Kind == "run_end" && sessions.BusinessRunStatus(*business) != "waiting_for_input" {
			_ = json.Unmarshal(business.Extra["run_id"], &runID)
			for _, entry := range entries {
				var id string
				_ = json.Unmarshal(entry.Extra["run_id"], &id)
				if entry.Kind == "run_start" && id == runID {
					var spec struct {
						RequestID string `json:"client_request_id"`
					}
					_ = json.Unmarshal(entry.Extra["run_spec"], &spec)
					requestID = spec.RequestID
					break
				}
			}
		}
	}
	for _, entry := range entries {
		if entry.Kind != "message" || entry.LoopName != "root" {
			continue
		}
		var message struct {
			Role string `json:"role"`
		}
		var entryRequest, entryRun string
		if json.Unmarshal(entry.Message, &message) != nil || message.Role != "user" {
			continue
		}
		_ = json.Unmarshal(entry.Extra["client_request_id"], &entryRequest)
		_ = json.Unmarshal(entry.Extra["input_run_id"], &entryRun)
		if requestID != "" && entryRequest == requestID && entryRun == runID {
			consumedRequest = requestID
			break
		}
	}
	idle, err := reader.CanCompactIdle(r.ctx, r.lookup, runID, consumedRequest)
	return err == nil && idle
}

func (r *runState) finishCompaction() (*runner.RunRequest, error) {
	if r.spec.CompactionPreference != "economical" {
		_, err := r.compact(r.branchTip, "auto")
		return nil, err
	}
	spec, credential, err := r.compactionConfig()
	if err != nil {
		return nil, err
	}
	needed, err := compaction.NeedsIdle(r.handle, r.branchTip, spec, credential, r.compactionRequestBuilder(spec, credential))
	if err != nil || !needed {
		return nil, err
	}
	if !r.idleCompactionAllowed() {
		return nil, nil
	}
	entries, err := r.handle.Entries()
	if err != nil {
		return nil, err
	}
	request := runner.EconomicalCompactionRequest(r.lookup.SessionID, r.lookup.UserID, "run:"+r.claim.Request.RunID, sessions.AdmissionLogSeq(sessions.HistoryFromEntries(entries)))
	return &request, nil
}

func (r *runState) finishAndCompact(outcome sessions.RunOutcome) error {
	e := r.e

	if _, _, err := r.drainInputs(); err != nil {
		return err
	}
	if err := r.review.finalize(); err != nil {
		return err
	}
	outcome.PlanStatuses = r.planSnapshot()
	r.snapshotCurrent(r.handle)
	outcome = r.afterSnapshotOutcome(outcome)
	if state := CWDStateFromContext(r.ctx); state != nil {
		cwd := state.Get()
		outcome.WorkspaceCWD = &cwd
	}
	if err := r.handle.AppendEnd(r.ctx, outcome); err != nil {
		return err
	}
	r.runStatus = outcome.Status
	var idleRequest *runner.RunRequest
	if !r.compactedThisRun && !r.handle.Rewound() {
		var err error
		idleRequest, err = r.finishCompaction()
		if err != nil && !errors.Is(err, compaction.ErrSkipped) && e.Logger != nil {
			e.Logger.Warn("automatic compaction failed", "session_id", r.lookup.SessionID, "error_type", fmt.Sprintf("%T", err))
		}
	}
	if r.workCtx.Err() != nil {
		_, _, _ = r.handle.DrainRunCommands(r.ctx, r.claim.Request.RunID, r.branchTip, true)
	}
	r.stopRenew()
	finished := r.handle
	r.handle = nil
	closeErr := finished.Close(r.ctx)
	if idleRequest != nil && closeErr == nil {
		if _, err := e.Redis.SubmitRun(r.ctx, *idleRequest); err != nil && e.Logger != nil {
			e.Logger.Warn("idle compaction submission failed", "session_id", r.lookup.SessionID, "error_type", fmt.Sprintf("%T", err))
		}
	}
	return nil
}

func (r *runState) handoff(index int) error {
	e := r.e

	if !r.review.closed {
		close(r.review.requests)
		r.review.closed = true
		<-r.review.done
	}
	if err := r.review.collect(); err != nil {
		return err
	}
	cwd, workspaceRoot := CWDStateFromContext(r.ctx).Paths()
	state := sessions.StepBoundary{RunID: r.claim.Request.RunID, StepIndex: index - 1, TurnLimit: r.maxTurns, TurnID: r.lastTurnID,
		BranchTip: r.branchTip, SystemPrompt: r.prompt, Compacted: r.compactedThisRun,
		NoToolRetries: r.noToolRetries, LastOutput: r.lastOutput, ToolCallLog: r.toolCallLog, CWD: cwd, WorkspaceRoot: workspaceRoot}
	record, err := sessions.StepEntry("step_end", state)
	if err != nil {
		return err
	}
	written, err := r.handle.Append(r.ctx, record)
	if err != nil {
		return err
	}
	var encrypted string
	if r.runtimeEnv != nil || r.secrets.RegistryToken != "" {
		encrypted, err = serviceauth.EncryptRuntimeSecrets(e.ServiceKey, r.lookup.SessionID, r.claim.Request.RunID, r.secrets)
		if err != nil {
			return err
		}
	}
	request := runner.RunRequest{SessionID: r.lookup.SessionID, UserID: r.lookup.UserID,
		RunID: r.claim.Request.RunID, Kind: "resume", HandoffLogSeq: written.LogSeq, RuntimeEnv: encrypted}
	for {
		if _, err = e.Redis.SubmitRun(r.ctx, request); err == nil {
			break
		}
		select {
		case <-r.ctx.Done():
			return r.ctx.Err()
		case <-time.After(time.Second):
		}
	}
	observability.Handoff()
	r.stopRenew()
	finished := r.handle
	r.handle = nil
	r.runStatus = "handoff"
	_ = finished.Close(r.ctx)
	return nil
}

func (r *runState) finishMaxTurns() error {
	summary := fmt.Sprintf("⚠️ 因达到 %d 轮执行上限，智能体被中断。\n共记录 %d 次工具调用。", r.maxTurns, len(r.toolCallLog))
	if strings.TrimSpace(r.lastOutput) != "" {
		summary += "\n最后输出预览:\n  " + clipText(r.lastOutput, 500)
	}
	summary += "\n工具调用记录:"
	for _, item := range r.toolCallLog {
		summary += "\n" + item
	}
	if entry, appendErr := appendMessage(r.ctx, r.handle, r.branchTip, map[string]any{"role": "assistant", "content": summary}); appendErr != nil {
		return appendErr
	} else {
		r.branchTip = entry.ID
		r.messages = append(r.messages, map[string]any{"role": "assistant", "content": summary})
	}
	var structured json.RawMessage
	if r.headless {
		structured = headlessEndResult(summary, r.outputSchema, "")
	}
	return r.endRun(sessions.RunOutcome{Status: "failed", FinishReason: "max_turns", StructuredResult: structured})
}
