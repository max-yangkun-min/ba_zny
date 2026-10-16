package diag

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

const flushInterval = 10 * time.Second

const maxTrackedKeys = 512

const maxErrorLen = 512

// Fields carries the request context an operator needs to locate a failure:
// which route, which session, which user. Keep it small — this is a log line,
// not a trace.
type Fields struct {
	Route     string
	SessionID string
	UserID    string
}

// FromRequest fills Fields from the request being served. The raw path is kept
// rather than a route pattern: an operator chasing a live fault greps for the
// exact URL they saw fail. Path variety does not fragment the repeat counters,
// which key on the error alone.
func FromRequest(r *http.Request, sessionID string) Fields {
	if r == nil {
		return Fields{SessionID: sessionID}
	}
	return Fields{Route: r.URL.Path, SessionID: sessionID}
}

type key struct {
	event     string
	signature string
}

type reporter struct {
	mu     sync.Mutex
	seen   map[key]bool
	counts map[key]int
	timer  *time.Timer
}

var defaultReporter = &reporter{}

// Report records an internal error that the caller is about to flatten into a
// 5xx response. It never blocks on IO beyond the log write and is safe to call
// from any goroutine.
//
// Callers must not pass errors that represent ordinary outcomes — a missing row
// answered with 404 is not a fault and would only add noise.
func Report(event string, err error, fields Fields) {
	if err == nil {
		return
	}
	defaultReporter.report(event, err, fields, time.Now)
}

func (rp *reporter) report(event string, err error, fields Fields, now func() time.Time) {
	message := truncate(err.Error(), maxErrorLen)
	k := key{event: event, signature: message}

	rp.mu.Lock()
	if rp.seen == nil {
		rp.seen = make(map[key]bool)
		rp.counts = make(map[key]int)
	}
	first := !rp.seen[k]
	if first {
		if len(rp.seen) >= maxTrackedKeys {
			rp.seen = make(map[key]bool)
		}
		rp.seen[k] = true
	} else {
		rp.counts[k]++
		if rp.timer == nil {
			rp.timer = time.AfterFunc(flushInterval, rp.flush)
		}
	}
	rp.mu.Unlock()

	if !first {
		return
	}
	encoded, _ := json.Marshal(map[string]any{
		"component":  "go",
		"event":      event,
		"error":      message,
		"error_type": errorType(err),
		"route":      fields.Route,
		"session_id": fields.SessionID,
		"user_id":    fields.UserID,
		"first_seen": now().UTC().Format(time.RFC3339Nano),
	})
	log.Printf("go_internal_error %s", encoded)
}

func (rp *reporter) flush() {
	rp.mu.Lock()
	type repeat struct {
		Event string `json:"event"`
		Error string `json:"error"`
		Count int    `json:"count"`
	}
	repeats := make([]repeat, 0, len(rp.counts))
	for k, count := range rp.counts {
		repeats = append(repeats, repeat{Event: k.event, Error: k.signature, Count: count})
	}
	rp.counts = make(map[key]int)
	rp.timer = nil
	rp.mu.Unlock()

	if len(repeats) == 0 {
		return
	}
	sort.Slice(repeats, func(i, j int) bool {
		if repeats[i].Count != repeats[j].Count {
			return repeats[i].Count > repeats[j].Count
		}
		return repeats[i].Event < repeats[j].Event
	})
	encoded, _ := json.Marshal(map[string]any{
		"component": "go",
		"window_s":  int(flushInterval / time.Second),
		"repeats":   repeats,
	})
	log.Printf("go_internal_error_repeats %s", encoded)
}

func errorType(err error) string {
	return strings.TrimPrefix(fmt.Sprintf("%T", err), "*")
}

func truncate(value string, limit int) string {
	if len(value) <= limit {
		return value
	}
	return value[:limit] + "…"
}
