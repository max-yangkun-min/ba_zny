package runner

import (
	"context"
	"errors"
	"time"
)

// ReplayDomain is the existing retained playback domain. History ownership and
// run lifecycle remain in Go; the callback must never acquire the owner's lock.
type ReplayDomain interface {
	SessionMaintenance(context.Context, any, any) error
}

// ReplayOwned is shared with the legacy history endpoint. It drains accepted
// writes until playback/explicit stop has settled, then lets its caller end the
// existing Go run and release history ownership.
func ReplayOwned(requestCtx context.Context, query ReplayDomain, request map[string]any, drain func(context.Context) error) (map[string]any, error) {
	sid, _ := request["session_id"].(string)
	request["operation"] = "replay"
	ctx := context.WithoutCancel(requestCtx)
	type outcome struct {
		result map[string]any
		err    error
	}
	done := make(chan outcome, 1)
	go func() {
		var result map[string]any
		err := query.SessionMaintenance(ctx, request, &result)
		done <- outcome{result, err}
	}()
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	cancelled := requestCtx.Done()
	var firstErr error
	var completed *outcome
	stopRequested, stopping := false, false
	type stopResult struct {
		stopped bool
		err     error
	}
	stops := make(chan stopResult, 1)
	stop := func() {
		if stopping || completed != nil {
			return
		}
		stopping = true
		go func() {
			var result struct {
				Stopped bool `json:"stopped"`
			}
			err := query.SessionMaintenance(ctx, map[string]any{"session_id": sid, "operation": "replay-stop"}, &result)
			stops <- stopResult{result.Stopped, err}
		}()
	}
	for {
		if completed != nil && !stopping {
			return completed.result, errors.Join(firstErr, completed.err, drain(ctx))
		}
		select {
		case result := <-done:
			completed = &result
			done = nil
		case result := <-stops:
			stopping = false
			if result.err != nil && firstErr == nil {
				firstErr = result.err
			}
			if result.stopped {
				stopRequested = false
			}
		case <-cancelled:
			cancelled = nil
			stopRequested = true
			stop()
		case <-ticker.C:
			if err := drain(ctx); err != nil {
				if firstErr == nil {
					firstErr = err
				}
				stopRequested = true
			}
			if stopRequested {
				stop()
			}
		}
	}
}

func (h *RunHandle) DrainHistoryWrites(ctx context.Context) error {
	if h == nil || h.writer == nil {
		return errors.New("session is not owned")
	}
	return (HistoryWrites{Queue: h.lease.Redis}).Drain(ctx, h.lease.SessionID, h.writer)
}
