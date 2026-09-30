package loop

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner"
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
	heartbeat := time.NewTicker(10 * time.Second)
	defer heartbeat.Stop()
	reclaim := time.NewTicker(5 * time.Second)
	defer reclaim.Stop()
	background := time.NewTicker(2 * time.Second)
	defer background.Stop()
	if err := e.Redis.Heartbeat(ctx, e.RunnerID); err != nil {
		return err
	}
	start := func(claims []runner.PendingRun) {
		for _, claim := range claims {
			runs.Add(1)
			go func() {
				defer runs.Done()
				for {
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
		start(claims)
		select {
		case <-heartbeat.C:
			_ = e.Redis.Heartbeat(ctx, e.RunnerID)
		default:
		}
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
	runs.Wait()
	return nil
}
