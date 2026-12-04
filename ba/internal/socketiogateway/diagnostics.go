package socketiogateway

import (
	"errors"
	"fmt"
	"log"
	"strings"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

// maxLoggedFrame is the size at which one frame is worth a separate line. The
// gateway's own websocket read limit is 1 MB, and a whole-history replay arrives
// as one turn:events frame, so anything above a few hundred kilobytes explains a
// disconnect on its own.
const maxLoggedFrame = 256 << 10

// transportCounters records what a single socket actually exchanged. Every
// disconnect needs this context: a message-size problem, a slow reader and a
// client-side reset all end with the same closed connection but a different
// counter shape.
type transportCounters struct {
	received        atomic.Int64
	receivedBytes   atomic.Int64
	receivedLargest atomic.Int64
	created         atomic.Int64
	createdLargest  atomic.Int64
	flushed         atomic.Int64
	flushedBytes    atomic.Int64
	flushedLargest  atomic.Int64
}

func (c *transportCounters) observeInbound(size int) {
	if c == nil {
		return
	}
	c.received.Add(1)
	c.receivedBytes.Add(int64(size))
	observeMax(&c.receivedLargest, int64(size))
}

func (c *transportCounters) observeCreated(size int64) {
	if c == nil || size <= 0 {
		return
	}
	c.created.Add(1)
	observeMax(&c.createdLargest, size)
}

func (c *transportCounters) observeFlushed(size int64) {
	if c == nil || size <= 0 {
		return
	}
	c.flushed.Add(1)
	c.flushedBytes.Add(size)
	observeMax(&c.flushedLargest, size)
}

func observeMax(target *atomic.Int64, size int64) {
	for {
		current := target.Load()
		if size <= current || target.CompareAndSwap(current, size) {
			return
		}
	}
}

// closeReason classifies why a transport went away. A browser-initiated close
// arrives as a websocket close frame, a rejected outbound write surfaces as a
// send error and a silent reset shows up as a read error. The three point at
// different owners, so they must stay distinguishable in the log.
func closeReason(err error) string {
	if err == nil {
		return "no_error"
	}
	var closed *websocket.CloseError
	if errors.As(err, &closed) {
		return fmt.Sprintf("close_code_%d", closed.Code)
	}
	text := strings.ToLower(err.Error())
	switch {
	case strings.Contains(text, "failed to get reader"), strings.Contains(text, "failed to read"):
		return "write_failed"
	case strings.Contains(text, "use of closed network connection"):
		return "local_close"
	}
	return failureKind(err)
}

// logSocketClosed records one completed transport with its counters. The sid is
// the one the peer was registered under, so this joins the existing socket trace.
func logSocketClosed(sid string, p *peer, reason string, description any) {
	if p == nil || p.counters == nil {
		return
	}
	c := p.counters
	detail := ""
	if description != nil {
		detail = fmt.Sprint(description)
	}
	log.Printf(
		"socket_closed sid=%q user=%q worker=%q reason=%q detail=%q elapsed_ms=%d received_frames=%d received_bytes=%d received_largest=%d flushed_frames=%d flushed_bytes=%d flushed_largest=%d queued_frames=%d queued_largest=%d",
		sid, p.user, p.pythonWorker(), reason, detail,
		time.Since(p.lifetime).Milliseconds(),
		c.received.Load(), c.receivedBytes.Load(), c.receivedLargest.Load(),
		c.flushed.Load(), c.flushedBytes.Load(), c.flushedLargest.Load(),
		c.created.Load(), c.createdLargest.Load(),
	)
}
