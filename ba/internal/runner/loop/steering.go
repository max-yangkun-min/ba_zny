package loop

import (
	"context"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
)

// Only the owner consumes input notices and writes conversation results.
func (r *runState) acceptSteer(notice steerNotice) bool {
	if r.consumedSteers[notice.id] {
		return false
	}
	if r.steerDeadline.IsZero() {
		r.steerDeadline = notice.at.Add(2 * time.Second)
	}
	return true
}

func (r *runState) sample(ctx context.Context, request llm.Request, delta func(llm.DeltaEvent)) (llm.Message, error) {
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	type response struct {
		message    llm.Message
		err        error
		panicValue any
	}
	done := make(chan response, 1)
	go func() {
		out := response{}
		defer func() { out.panicValue = recover(); done <- out }()
		if out.err = ctx.Err(); out.err != nil {
			return
		}
		out.message, out.err = modelForContext(ctx, r.e.Model).Complete(ctx, request, delta)
	}()
	for {
		select {
		case out := <-done:
			if out.panicValue != nil {
				panic(out.panicValue)
			}
			return out.message, out.err
		case notice := <-r.steers:
			if !r.acceptSteer(notice) {
				continue
			}
			cancel(llm.ErrSteered)
			out := <-done
			if out.panicValue != nil {
				panic(out.panicValue)
			} // Release response buffers and stop callbacks before continuing.
			return llm.Message{}, llm.ErrSteered
		case <-ctx.Done():
			out := <-done
			if out.panicValue != nil {
				panic(out.panicValue)
			}
			return out.message, ctx.Err()
		}
	}
}
