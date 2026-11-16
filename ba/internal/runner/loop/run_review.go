package loop

import (
	"context"
	"fmt"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/plan"
)

type reviewRequest struct {
	conversation []any
	trigger      string
}
type planReviewer struct {
	r             *runState
	cancel        context.CancelFunc
	requests      chan reviewRequest
	mu            sync.Mutex
	results       []sessions.Entry
	done          chan struct{}
	track, closed bool
}

func (r *runState) startReview() *planReviewer {
	e := r.e
	p := &planReviewer{r: r}
	reviewCtx, cancelReview := context.WithCancel(r.workCtx)
	p.cancel = cancelReview
	p.requests = make(chan reviewRequest, 1)
	p.done = make(chan struct{})
	files, trackPlan := r.tool.(plan.Files)
	trackPlan = trackPlan && r.spec.Mode == "executing"
	// Freeze run metadata before the worker starts; only live model snapshots change.
	spec, credential := r.spec, r.credentials
	p.track = trackPlan
	go func() {
		defer close(p.done)
		if !trackPlan {
			return
		}
		for request := range p.requests {
			if reviewCtx.Err() != nil {
				return
			}
			callCtx, callCancel := context.WithTimeout(reviewCtx, 30*time.Second)
			currentSpec, currentCredential, err := r.model.runConfig(callCtx, spec, credential)
			var record *sessions.Entry
			if err == nil {
				record, err = plan.Review(callCtx, files, e.Model, currentSpec, currentCredential, request.conversation, request.trigger)
			}
			callCancel()
			if err != nil {
				if e.Logger != nil {
					e.Logger.Warn("plan review failed", "session_id", r.lookup.SessionID, "error_type", fmt.Sprintf("%T", err))
				}
				continue
			}
			if record != nil {
				p.mu.Lock()
				p.results = append(p.results, *record)
				p.mu.Unlock()
			}
		}
	}()
	return p
}
func (p *planReviewer) schedule(trigger string) {
	r := p.r
	if !p.track || p.closed {
		return
	}
	request := reviewRequest{conversation: append([]any(nil), r.messages...), trigger: trigger}
	select {
	case p.requests <- request:
	default:
		select {
		case <-p.requests:
		default:
		}
		select {
		case p.requests <- request:
		default:
		}
	}
}

func (p *planReviewer) collect() error {
	r := p.r
	p.mu.Lock()
	pending := p.results
	p.results = nil
	p.mu.Unlock()
	for _, record := range pending {
		record.ID = newID("plan")
		record.ParentID = r.branchTip
		written, err := r.handle.Append(r.ctx, record)
		if err != nil {
			return err
		}
		r.branchTip = written.ID
	}
	return nil
}

func (p *planReviewer) finalize() error {
	r := p.r
	if r.handle.Rewound() {
		if !p.closed {
			p.cancel()
			close(p.requests)
			p.closed = true
			<-p.done
		}
		return nil
	}
	if p.track && !p.closed {
		p.schedule("finalize")
		close(p.requests)
		p.closed = true
		<-p.done
	}
	return p.collect()
}

func (p *planReviewer) join(runErr error) {
	r := p.r
	if runErr != nil && r.handle != nil && !p.closed {
		p.cancel()
		_ = p.finalize()
	}
	p.cancel()
	if !p.closed {
		close(p.requests)
	}
	<-p.done
}
