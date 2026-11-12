package loop

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

// Replay is an existing Go-owned run with a retained playback domain instead
// of a model loop. It uses the same Redis lease, stop command and durable end.
func (e *Engine) runReplay(ctx context.Context, claim runner.PendingRun) error {
	if e.draining.Load() {
		return &PreclaimError{Err: errDraining}
	}
	query, ok := e.Server.(runner.ReplayDomain)
	if !ok {
		return &PermanentError{Err: errors.New("replay domain is unavailable")}
	}
	lookup := serverapi.Lookup{SessionID: claim.Request.SessionID, UserID: claim.Request.UserID}
	if err := e.Server.ValidateSession(ctx, lookup); err != nil {
		return &PreclaimError{Err: err}
	}
	spec, _ := json.Marshal(map[string]any{"session_id": lookup.SessionID, "user_id": lookup.UserID, "start_reason": "replay", "headless": claim.Request.Input.Headless, "client_request_id": claim.Request.Input.ClientRequestID, "message": claim.Request.Input.Message})
	limit := e.sessionLimit(lookup.UserID)
	owned, err := e.Redis.StartClaim(ctx, e.Workspace, e.RunnerID, limit, claim, spec)
	if err != nil || owned == nil {
		return err
	}
	work, cancel := context.WithCancel(ctx)
	defer cancel()
	watchCtx, stopWatch := context.WithCancel(context.WithoutCancel(ctx))
	watchDone := make(chan *runner.PendingCommand, 1)
	go func() { watchDone <- owned.WatchStop(watchCtx, claim.Request.RunID, nil, cancel) }()
	renewDone := make(chan struct{})
	go func() {
		defer close(renewDone)
		tick := time.NewTicker(10 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-watchCtx.Done():
				return
			case <-tick.C:
				_ = e.Redis.Heartbeat(watchCtx, e.RunnerID)
				if owned.Renew(watchCtx, limit) != nil {
					cancel()
					return
				}
			}
		}
	}()
	input := claim.Request.Input
	result, replayErr := runner.ReplayOwned(work, query, map[string]any{
		"session_id": lookup.SessionID, "message": input.Message,
		"input_metadata": map[string]any{"client_request_id": input.ClientRequestID, "input_run_id": claim.Request.RunID, "received_at": input.ReceivedAt, "time_zone": input.TimeZone, "context_attachments": input.ContextAttachments, "refs": input.Refs, "topic_asset_refs": input.TopicAssetRefs},
	}, owned.DrainHistoryWrites)
	stopWatch()
	observed := <-watchDone
	<-renewDone
	endCtx := context.WithoutCancel(ctx)
	if observed != nil {
		replayErr = errors.Join(replayErr, owned.RecordObservedStop(endCtx, *observed))
	}
	status, reason := "completed", "completed"
	if work.Err() != nil || result["interrupted"] == true {
		status, reason = "interrupted", "interrupted"
		if observed != nil {
			reason = "user_stop"
		}
	} else if replayErr != nil {
		status, reason = "failed", "replay_error"
	}
	outcome := sessions.RunOutcome{Status: status, FinishReason: reason}
	if replayErr != nil {
		outcome.Error = replayErr.Error()
	}
	return errors.Join(replayErr, owned.EndWithOutcome(endCtx, outcome))
}
