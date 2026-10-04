package loop

import (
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
	// After a rewind, compacting the old tip would reactivate the abandoned branch.
	if !r.compactedThisRun && !r.handle.Rewound() {
		if _, err := r.compact(r.branchTip, "auto"); err != nil && !errors.Is(err, compaction.ErrSkipped) && e.Logger != nil {
			e.Logger.Warn("automatic compaction failed", "session_id", r.lookup.SessionID, "error_type", fmt.Sprintf("%T", err))
		}
	}
	if r.workCtx.Err() != nil {
		_, _, _ = r.handle.DrainRunCommands(r.ctx, r.claim.Request.RunID, r.branchTip, true)
	}
	r.stopRenew()
	finished := r.handle
	r.handle = nil
	_ = finished.Close(r.ctx)
	return nil
}

func (r *runState) handoff(index int) error {
	e := r.e

	// Join existing reviews without running the run-end finalize hook.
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
	// Redis may be temporarily down. Keep ownership and retry without an upper drain limit.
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
