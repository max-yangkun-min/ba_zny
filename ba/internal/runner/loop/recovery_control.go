package loop

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
)

// Control recovery must remain available when model credentials or the sandbox
// are unavailable. It never prepares execution or drains unrelated input.
func (r *runState) finishControlRecovery() (finished bool, resultErr error) {
	if r.claim.Request.Kind != "recover" && !r.claim.Reclaimed {
		return false, nil
	}
	history, err := sessions.ReadRootHistoryAt(r.e.Workspace, r.claim.Request.SessionID)
	if err != nil {
		return false, nil // The ordinary preparation path reports invalid history.
	}
	latest := sessions.ActiveBusinessRun(history)
	if latest == nil {
		return false, nil
	}
	var runID string
	_ = json.Unmarshal(latest.Extra["run_id"], &runID)
	if runID != r.claim.Request.RunID {
		return false, nil
	}
	claim := r.claim
	var stop *runner.PendingCommand
	if latest.Kind == "run_start" {
		request, err := runner.RecoveryRequest(history)
		if err != nil || request.UserID != claim.Request.UserID || request.SessionID != claim.Request.SessionID {
			return false, nil
		}
		if claim.Request.Kind == "recover" {
			request.HandoffLogSeq = claim.Request.HandoffLogSeq
		}
		claim.Request = request
		commands, err := r.e.Redis.ReadCommandsAfter(r.ctx, request.SessionID, "0")
		if err != nil {
			return true, &PreclaimError{Err: err}
		}
		for _, pending := range commands {
			if pending.Command.Kind != "StopRun" {
				continue
			}
			var payload struct {
				RunID string `json:"run_id"`
			}
			if json.Unmarshal(pending.Command.Payload, &payload) == nil && payload.RunID == runID {
				stop = &pending
				break
			}
		}
		action := runner.RecoveryIntent(history)
		if stop == nil && action != runner.RecoveryStop && action != runner.RecoveryWait {
			return false, nil
		}
	} else if latest.Kind != "run_end" {
		return false, nil
	}
	// StartClaim checks the current run and log sequence again under the file
	// lock. An already ended delivery is acknowledged without opening execution.
	claim.Request.Kind = "recover"
	r.sessionLimit = r.e.sessionLimit(claim.Request.UserID)
	owned, err := r.e.Redis.StartClaim(r.ctx, r.e.Workspace, r.e.RunnerID, r.sessionLimit, claim, nil)
	if err != nil {
		return true, &PreclaimError{Err: err}
	}
	if owned == nil {
		return true, nil
	}
	r.claim, r.handle, r.recovering = claim, owned, true
	r.ctx = owned.Context()
	r.stopWatchers = func() {}
	defer func() {
		if r.handle != nil {
			closeCtx, cancel := context.WithTimeout(context.WithoutCancel(r.ctx), 10*time.Second)
			defer cancel()
			resultErr = errors.Join(resultErr, r.handle.Close(closeCtx))
			r.handle = nil
		}
	}()
	_ = json.Unmarshal(owned.RunSpec, &r.spec)
	observability.RunStart(r.spec.Headless, true)
	started := time.Now()
	defer func() { observability.RunEnd(r.runStatus, time.Since(started)) }()
	if stop != nil {
		if err := owned.RecordObservedStop(r.ctx, *stop); err != nil {
			return true, err
		}
	}
	r.history, err = owned.History()
	if err != nil {
		return true, err
	}
	if err := r.closeRecoveryStep(); err != nil {
		return true, err
	}
	if done, err := r.finishRecoveredControl(runner.RecoveryIntent(r.history)); done || err != nil {
		return done, err
	}
	return true, errors.New("recovery control changed while owning history")
}
