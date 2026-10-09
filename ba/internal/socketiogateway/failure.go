package socketiogateway

import (
	"context"
	"errors"
	"io"
	"log"
	"syscall"
	"time"
)

// Keep internal failures distinct without returning worker details to clients.
type workerCallError struct {
	stage, worker, op string
	status            int
	cause             error
}

func (e *workerCallError) Error() string { return e.stage + ": " + e.cause.Error() }
func (e *workerCallError) Unwrap() error { return e.cause }

func failureKind(err error) string {
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "deadline"
	case errors.Is(err, context.Canceled):
		return "canceled"
	case errors.Is(err, syscall.ECONNRESET):
		return "connection_reset"
	case errors.Is(err, syscall.ECONNREFUSED):
		return "connection_refused"
	case errors.Is(err, io.EOF):
		return "eof"
	case errors.Is(err, io.ErrUnexpectedEOF):
		return "unexpected_eof"
	default:
		return "error"
	}
}
func (g *Gateway) logFailure(event, sid, session, stage string, started time.Time, err error) {
	worker, op, status := "", "", 0
	var call *workerCallError
	if errors.As(err, &call) {
		stage, worker, op, status = call.stage, call.worker, call.op, call.status
	}
	// Never log args, response bodies, identity or raw exceptions.
	log.Printf("socket_operation_failed event=%q sid=%q session=%q stage=%q worker=%q op=%q status=%d kind=%q elapsed_ms=%d", event, sid, session, stage, worker, op, status, failureKind(err), time.Since(started).Milliseconds())
}
