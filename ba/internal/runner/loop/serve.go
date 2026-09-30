package loop

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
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
					if err == nil || errors.Is(err, context.Canceled) {
						return
					}
					// Provider and tool errors can include credential-bearing URLs.
					logger.Error("run failed", "session_id", claim.Request.SessionID, "run_id", claim.Request.RunID, "error_type", fmt.Sprintf("%T", err))
					var permanent *PermanentError
					if errors.As(err, &permanent) {
						if endErr := e.Redis.FailClaim(context.Background(), e.Workspace, claim, "invalid_request"); endErr != nil {
							logger.Error("failed to close invalid run", "session_id", claim.Request.SessionID, "error_type", fmt.Sprintf("%T", endErr))
						}
						return
					}
					var pending *PreclaimError
					if !errors.As(err, &pending) {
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

// BeginDrain never cancels run contexts: in-flight LLM and tools finish pairing.
func (e *Engine) BeginDrain() { e.draining.Store(true); observability.SetDraining(true) }
