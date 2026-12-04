package loop

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net"
	"net/url"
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
	if err := e.Redis.Heartbeat(ctx, e.RunnerID); err != nil {
		return err
	}
	returnClaim := func(claim runner.PendingRun, ownershipFailure bool) {
		if claim.Reclaimed && !ownershipFailure {
			return
		}
		for e.Redis.ReturnRun(lifeCtx, claim, e.RunnerID) != nil {
			logger.Error("return pending run failed", "session_id", claim.Request.SessionID)
			time.Sleep(time.Second)
		}
	}
	start := func(claims []runner.PendingRun) {
		for _, claim := range claims {
			runs.Add(1)
			go func() {
				defer runs.Done()
				var attempt, suppressed int
				var lastCategory string
				var lastLog time.Time
				retry := func(err error, message string) {
					attempt++
					delay := retryDelay(attempt, rand.Float64())
					var pending *PreclaimError
					if errors.As(err, &pending) && !pending.RetryUntil.IsZero() {
						delay = min(delay, max(0, time.Until(pending.RetryUntil)))
					}
					category := runErrorCategory(err)
					now := time.Now()
					if lastLog.IsZero() || category != lastCategory || now.Sub(lastLog) >= 30*time.Second {
						extra := []any{"attempt", attempt, "suppressed", suppressed, "retry_delay_ms", delay.Milliseconds()}
						if suppressed > 0 && lastCategory != "" {
							extra = append(extra, "suppressed_category", lastCategory)
						}
						logRunError(logger, claim.Request.SessionID, claim.Request.RunID, err, category, message, extra...)
						lastLog, lastCategory, suppressed = now, category, 0
					} else {
						suppressed++
					}
					select {
					case <-ctx.Done():
					case <-time.After(delay):
					}
				}
				for {
					if ctx.Err() != nil {
						returnClaim(claim, false)
						return
					}
					err := e.Run(context.Background(), claim)
					if errors.Is(err, runner.ErrLeaseLost) || errors.Is(err, runner.ErrAdmissionAck) {
						returnClaim(claim, true)
						return
					}
					var pending *PreclaimError
					var permanent *PermanentError
					isPending, isPermanent := errors.As(err, &pending), errors.As(err, &permanent)
					if err == nil || (errors.Is(err, context.Canceled) && !isPending && !isPermanent) {
						return
					}
					if !isPending {
						logRunFailure(logger, claim.Request.SessionID, claim.Request.RunID, err)
					}
					if isPermanent {
						attempt, suppressed, lastCategory, lastLog = 0, 0, "", time.Time{}
						for {
							if ctx.Err() != nil {
								returnClaim(claim, false)
								return
							}
							code, message := preparationFailure(err)
							endErr := e.Redis.FailClaim(context.Background(), e.Workspace, claim, code, message)
							if endErr == nil {
								return
							}
							if !retryablePreclaim(endErr) {
								logRunError(logger, claim.Request.SessionID, claim.Request.RunID, endErr,
									runErrorCategory(endErr), "failed to close invalid run")
								return
							}
							retry(endErr, "failed to close invalid run")
						}
					}
					if !isPending {
						return
					}
					retry(err, "run failed")
				}
			}()
		}
	}
	// Stale runs are reclaimed on their own loop.
	//
	// This used to sit inside the claim loop's select with a default branch, so
	// it ran only when a tick happened to be ready at the moment the loop came
	// around. The claim loop blocks for one second per pass, so most passes took
	// the default and skipped reclamation entirely; a run whose owner stopped
	// heartbeating could then stay pending indefinitely, and no other instance
	// had a way to take it.
	var reclaiming sync.WaitGroup
	reclaiming.Add(1)
	go func() {
		defer reclaiming.Done()
		for {
			select {
			case <-ctx.Done():
				return
			case <-reclaim.C:
				stale, err := e.Redis.ClaimStale(ctx, e.RunnerID, 30*time.Second, 10)
				if err != nil {
					if ctx.Err() == nil {
						logger.Error("reclaim failed", "error_type", fmt.Sprintf("%T", err))
					}
					continue
				}
				start(stale)
			}
		}
	}()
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
				returnClaim(claim, false)
			}
			break
		}
		start(claims)
	}
	e.BeginDrain()
	runs.Wait()
	stopLife()
	<-heartbeatDone
	// The reclaim loop stops on the same context the claim loop does, but a
	// reclaimed run may already be starting, so wait before unregistering: an
	// unregistered runner's pending entries become claimable by others, and this
	// instance must not still be starting one.
	reclaiming.Wait()
	_ = e.Redis.UnregisterRunner(context.Background(), e.RunnerID)
	return nil
}

func retryDelay(attempt int, random float64) time.Duration {
	// Double from 500 ms to a 16 s base, then apply up to 20% jitter.
	base := 500 * time.Millisecond << min(attempt-1, 5)
	return time.Duration(float64(base) * (0.8 + 0.4*random))
}

func runErrorCategory(err error) string {
	var status *serverapi.StatusError
	var network net.Error
	var request *url.Error
	switch {
	case serverapi.IsHistoryChangedError(err), errors.Is(err, sessions.ErrHistoryChanged):
		return "history_changed"
	case errors.As(err, &status) && status != nil:
		return "http_status"
	case errors.Is(err, context.DeadlineExceeded):
		return "deadline"
	case errors.Is(err, context.Canceled):
		return "canceled"
	case errors.Is(err, runner.ErrUserLimit):
		return "user_limit"
	case errors.Is(err, runner.ErrLeaseHeld):
		return "lease_held"
	case errors.Is(err, sessions.ErrHistoryBusy):
		return "history_busy"
	case errors.Is(err, errDraining):
		return "draining"
	case errors.As(err, &network), errors.As(err, &request):
		return "network"
	default:
		return ""
	}
}

func logRunFailure(logger *slog.Logger, sessionID, runID string, err error) {
	logRunError(logger, sessionID, runID, err, runErrorCategory(err), "run failed")
}

func logRunError(logger *slog.Logger, sessionID, runID string, err error, category, message string, extra ...any) {
	// The type alone is not enough to act on: a PermanentError wraps the real
	// reason, and without it preparation failures only ever show up as
	// "invalid_request" in history with nothing explaining why.
	fields := []any{"session_id", sessionID, "run_id", runID, "error_type", fmt.Sprintf("%T", err), "error", err.Error()}
	if category != "" {
		fields = append(fields, "error_category", category)
	}
	var status *serverapi.StatusError
	if errors.As(err, &status) && status != nil {
		if status.Code >= 100 && status.Code <= 599 {
			fields = append(fields, "http_status", status.Code)
		}
		switch status.Path {
		case "/internal/runner/prepare", "/internal/daemon/call":
			fields = append(fields, "internal_route", status.Path)
		}
	}
	fields = append(fields, extra...)
	var pending *PreclaimError
	isWaiting := errors.As(err, &pending) || message != "run failed"
	switch category {
	case "history_busy", "lease_held", "history_changed":
		if isWaiting {
			if message == "run failed" {
				message = "run waiting"
			}
			logger.Warn(message, fields...)
			return
		}
	}
	logger.Error(message, fields...)
}

// BeginDrain never cancels run contexts: in-flight LLM and tools finish pairing.
func (e *Engine) BeginDrain() { e.draining.Store(true); observability.SetDraining(true) }

func preparationFailure(err error) (string, string) {
	var status *serverapi.StatusError
	if errors.As(err, &status) {
		if code, message := status.UserDetail(); message != "" {
			return code, message
		}
		switch status.Code {
		case 403:
			return "access_denied", "当前账号没有权限处理此对话，请检查账号权限。"
		case 404:
			return "not_found", "找不到对话或所需的工作环境，请刷新后重试。"
		}
	}
	if errors.Is(err, errRuntimeBindingMismatch) {
		return "runtime_mismatch", "当前对话的工作环境不匹配，请刷新后重试。"
	}
	if errors.Is(err, runner.ErrPreparationBudget) {
		return "preparation_timeout", "消息准备失败，请稍后重试。"
	}
	return "invalid_request", "消息无法开始处理，请检查请求后重试。"
}
