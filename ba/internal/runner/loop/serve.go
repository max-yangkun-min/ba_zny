package loop

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

// Serve claims starts until ctx is cancelled, then waits for active sessions.
// Each session has its own goroutine and P4's file lock is the owner fence.
func (e *Engine) Serve(ctx context.Context) error {
	if err := e.Redis.Init(ctx); err != nil {
		return err
	}
	logger := e.Logger
	if logger == nil {
		logger = slog.Default()
	}
	var runs sync.WaitGroup
	lifeCtx, stopLife := context.WithCancel(context.Background())
	defer stopLife()
	heartbeatDone := make(chan struct{})
	go func() {
		defer close(heartbeatDone)
		ticker := time.NewTicker(10 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-lifeCtx.Done():
				return
			case <-ticker.C:
				_ = e.Redis.Heartbeat(lifeCtx, e.RunnerID)
			}
		}
	}()
	defer func() { stopLife(); <-heartbeatDone }()
	reclaim := time.NewTicker(5 * time.Second)
	defer reclaim.Stop()
	background := time.NewTicker(2 * time.Second)
	defer background.Stop()
	if err := e.Redis.Heartbeat(ctx, e.RunnerID); err != nil {
		return err
	}
	returnClaim := func(claim runner.PendingRun) {
		if claim.Reclaimed {
			// Keep taken-over work pending under this runner: once it leaves the
			// registry another runner reclaims it again and still sees the lost
			// owner. Resubmitting would turn it into a fresh start.
			return
		}
		for e.Redis.ReturnRun(lifeCtx, claim) != nil {
			logger.Error("return pending run failed", "session_id", claim.Request.SessionID)
			time.Sleep(time.Second)
		}
	}
	start := func(claims []runner.PendingRun) {
		for _, claim := range claims {
			runs.Add(1)
			go func() {
				defer runs.Done()
				for {
					if ctx.Err() != nil {
						returnClaim(claim)
						return
					}
					err := e.Run(context.Background(), claim)
					var pending *PreclaimError
					var permanent *PermanentError
					isPending, isPermanent := errors.As(err, &pending), errors.As(err, &permanent)
					// A dependency may cancel preparation while Serve is still live.
					// Only an owned run's cancellation has already settled its delivery.
					if err == nil || (errors.Is(err, context.Canceled) && !isPending && !isPermanent) {
						return
					}
					// Provider and tool errors can include credential-bearing URLs.
					logRunFailure(logger, claim.Request.SessionID, claim.Request.RunID, err)
					if isPermanent {
						// Keep the rejection decision: retry only its idempotent durable
						// write/ack, not preparation or execution of the rejected request.
						for {
							if ctx.Err() != nil {
								returnClaim(claim)
								return
							}
							endErr := e.Redis.FailClaim(context.Background(), e.Workspace, claim, "invalid_request")
							if endErr == nil {
								return
							}
							logger.Error("failed to close invalid run", "session_id", claim.Request.SessionID, "error_type", fmt.Sprintf("%T", endErr))
							if !retryablePreclaim(endErr) {
								// An invalid history still needs repair/recovery; never ack it
								// without a durable result or loop forever on corrupt data.
								return
							}
							select {
							case <-ctx.Done():
								returnClaim(claim)
								return
							case <-time.After(3 * time.Second):
							}
						}
					}
					if !isPending {
						return
					}
					select {
					case <-ctx.Done():
						returnClaim(claim)
						return
					case <-time.After(3 * time.Second):
					}
				}
			}()
		}
	}
	for ctx.Err() == nil {
		claims, err := e.Redis.ClaimNew(ctx, e.RunnerID, 10)
		if err != nil {
			if ctx.Err() != nil {
				break
			}
			logger.Error("claim failed", "error", err)
			select {
			case <-ctx.Done():
				break
			case <-time.After(time.Second):
			}
			continue
		}
		if ctx.Err() != nil {
			for _, claim := range claims {
				returnClaim(claim)
			}
			break
		}
		start(claims)
		select {
		case <-reclaim.C:
			stale, err := e.Redis.ClaimStale(ctx, e.RunnerID, 30*time.Second, 10)
			if err != nil {
				logger.Error("reclaim failed", "error_type", fmt.Sprintf("%T", err))
			} else {
				start(stale)
			}
		default:
		}
		select {
		case <-background.C:
			if ctx.Err() == nil {
				if err := e.Redis.ScanBackground(ctx, e.Workspace); err != nil && ctx.Err() == nil {
					logger.Error("background scan failed", "error_type", fmt.Sprintf("%T", err))
				}
			}
		default:
		}
	}
	e.BeginDrain()
	runs.Wait()
	stopLife()
	<-heartbeatDone
	_ = e.Redis.UnregisterRunner(context.Background(), e.RunnerID)
	return nil
}

func logRunFailure(logger *slog.Logger, sessionID, runID string, err error) {
	fields := []any{"session_id", sessionID, "run_id", runID, "error_type", fmt.Sprintf("%T", err)}
	var status *serverapi.StatusError
	if errors.As(err, &status) && status != nil {
		fields = append(fields, "error_category", "http_status")
		if status.Code >= 100 && status.Code <= 599 {
			fields = append(fields, "http_status", status.Code)
		}
		// Keep only fixed routes. Error text, response bodies and arbitrary URLs
		// can contain credentials, including when preparation wraps the error.
		switch status.Path {
		case "/internal/runner/run-spec", "/internal/runner/credential", "/internal/runner/tool-env",
			"/internal/runner/execution-binding", "/internal/daemon/call",
			"/internal/runner/context-atoms", "/internal/runner/hook-configs":
			fields = append(fields, "internal_route", status.Path)
		}
	} else {
		category := ""
		switch {
		case errors.Is(err, context.DeadlineExceeded):
			category = "deadline"
		case errors.Is(err, context.Canceled):
			category = "canceled"
		case errors.Is(err, runner.ErrUserLimit):
			category = "user_limit"
		case errors.Is(err, runner.ErrLeaseHeld):
			category = "lease_held"
		case errors.Is(err, sessions.ErrHistoryBusy):
			category = "history_busy"
		case errors.Is(err, runner.ErrBackgroundPending):
			category = "background_pending"
		case errors.Is(err, errDraining):
			category = "draining"
		}
		if category != "" {
			fields = append(fields, "error_category", category)
		}
	}
	logger.Error("run failed", fields...)
}

// BeginDrain never cancels run contexts: in-flight LLM and tools finish pairing.
func (e *Engine) BeginDrain() { e.draining.Store(true); observability.SetDraining(true) }
