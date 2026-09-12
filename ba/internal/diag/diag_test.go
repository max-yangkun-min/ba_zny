package diag

import (
	"bytes"
	"encoding/json"
	"errors"
	"log"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// captureLog redirects the standard logger for the duration of fn.
func captureLog(t *testing.T, fn func()) string {
	t.Helper()
	var buffer bytes.Buffer
	flags := log.Flags()
	writer := log.Writer()
	log.SetOutput(&buffer)
	log.SetFlags(0)
	defer func() {
		log.SetOutput(writer)
		log.SetFlags(flags)
	}()
	fn()
	return buffer.String()
}

func freshReporter() *reporter { return &reporter{} }

func decodePayload(t *testing.T, line string) map[string]any {
	t.Helper()
	_, encoded, found := strings.Cut(line, " ")
	if !found {
		t.Fatalf("log line has no payload: %q", line)
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(encoded), &payload); err != nil {
		t.Fatalf("payload is not JSON: %v (%q)", err, encoded)
	}
	return payload
}

// The whole point of this package is that the first sighting of an error
// survives; a sampler that drops it would leave the same blind spot the code
// was written to remove.
func TestFirstOccurrenceIsLoggedInFull(t *testing.T) {
	rp := freshReporter()
	stamp := time.Date(2026, 9, 10, 9, 30, 0, 0, time.UTC)
	output := captureLog(t, func() {
		rp.report("session_owner_lookup", errors.New("database is locked"),
			Fields{Route: "/api/sessions/abc", SessionID: "abc", UserID: "u1"},
			func() time.Time { return stamp })
	})

	if !strings.HasPrefix(output, "go_internal_error ") {
		t.Fatalf("unexpected event name: %q", output)
	}
	payload := decodePayload(t, strings.TrimSpace(output))
	for field, want := range map[string]string{
		"error":      "database is locked",
		"route":      "/api/sessions/abc",
		"session_id": "abc",
		"user_id":    "u1",
		"event":      "session_owner_lookup",
		"component":  "go",
	} {
		if got, _ := payload[field].(string); got != want {
			t.Errorf("%s = %q, want %q", field, got, want)
		}
	}
	if payload["first_seen"] != stamp.Format(time.RFC3339Nano) {
		t.Errorf("first_seen = %v", payload["first_seen"])
	}
}

// A wedged dependency produced ~700 identical failures per minute in
// production. Repeats must not reach the log one line at a time.
func TestRepeatsAreNotLoggedIndividually(t *testing.T) {
	rp := freshReporter()
	now := func() time.Time { return time.Unix(0, 0) }
	output := captureLog(t, func() {
		for i := 0; i < 500; i++ {
			rp.report("session_reader", errors.New("database is locked"), Fields{}, now)
		}
	})
	if lines := strings.Count(output, "go_internal_error "); lines != 1 {
		t.Fatalf("logged %d lines for 500 identical errors, want 1", lines)
	}
	rp.mu.Lock()
	count := rp.counts[key{event: "session_reader", signature: "database is locked"}]
	rp.mu.Unlock()
	if count != 499 {
		t.Fatalf("repeat count = %d, want 499", count)
	}
}

// Suppressing repeats must never suppress a *different* error: the second
// distinct failure is often the one that explains the first.
func TestDistinctErrorsEachLogOnce(t *testing.T) {
	rp := freshReporter()
	now := func() time.Time { return time.Unix(0, 0) }
	output := captureLog(t, func() {
		for i := 0; i < 50; i++ {
			rp.report("session_reader", errors.New("database is locked"), Fields{}, now)
			rp.report("session_reader", errors.New("context canceled"), Fields{}, now)
			rp.report("session_owner_lookup", errors.New("database is locked"), Fields{}, now)
		}
	})
	if lines := strings.Count(output, "go_internal_error "); lines != 3 {
		t.Fatalf("logged %d lines for 3 distinct errors, want 3", lines)
	}
}

func TestFlushSummarisesRepeats(t *testing.T) {
	rp := freshReporter()
	now := func() time.Time { return time.Unix(0, 0) }
	captureLog(t, func() {
		for i := 0; i < 10; i++ {
			rp.report("session_reader", errors.New("database is locked"), Fields{}, now)
		}
	})
	output := captureLog(t, rp.flush)
	if !strings.HasPrefix(output, "go_internal_error_repeats ") {
		t.Fatalf("unexpected flush line: %q", output)
	}
	payload := decodePayload(t, strings.TrimSpace(output))
	repeats, _ := payload["repeats"].([]any)
	if len(repeats) != 1 {
		t.Fatalf("repeats = %v", repeats)
	}
	entry, _ := repeats[0].(map[string]any)
	if count, _ := entry["count"].(float64); count != 9 {
		t.Errorf("count = %v, want 9", count)
	}
	// A flushed window must start empty, otherwise counts accumulate forever.
	rp.mu.Lock()
	remaining := len(rp.counts)
	rp.mu.Unlock()
	if remaining != 0 {
		t.Errorf("counts not reset after flush: %d", remaining)
	}
}

func TestFlushWithoutRepeatsIsSilent(t *testing.T) {
	rp := freshReporter()
	if output := captureLog(t, rp.flush); output != "" {
		t.Fatalf("flush logged %q with nothing pending", output)
	}
}

// Error strings can embed request-specific data, so the dedup table would grow
// without bound on a long-lived process.
func TestTrackedKeysAreBounded(t *testing.T) {
	rp := freshReporter()
	now := func() time.Time { return time.Unix(0, 0) }
	captureLog(t, func() {
		for i := 0; i < maxTrackedKeys*3; i++ {
			rp.report("session_reader", errors.New(string(rune('a'+i%26))+strings.Repeat("x", i%7)+string(rune(i))), Fields{}, now)
		}
	})
	rp.mu.Lock()
	tracked := len(rp.seen)
	rp.mu.Unlock()
	if tracked > maxTrackedKeys {
		t.Fatalf("tracked %d keys, cap is %d", tracked, maxTrackedKeys)
	}
}

func TestOversizedErrorIsTruncated(t *testing.T) {
	rp := freshReporter()
	now := func() time.Time { return time.Unix(0, 0) }
	output := captureLog(t, func() {
		rp.report("session_reader", errors.New(strings.Repeat("q", maxErrorLen*3)), Fields{}, now)
	})
	payload := decodePayload(t, strings.TrimSpace(output))
	message, _ := payload["error"].(string)
	if len([]rune(message)) > maxErrorLen+1 {
		t.Fatalf("error not truncated: %d runes", len([]rune(message)))
	}
}

func TestNilErrorIsIgnored(t *testing.T) {
	if output := captureLog(t, func() { Report("session_reader", nil, Fields{}) }); output != "" {
		t.Fatalf("nil error logged %q", output)
	}
}

func TestFromRequestCarriesRouteAndSession(t *testing.T) {
	request := httptest.NewRequest("GET", "/api/sessions/2026-0910-abc/turns", nil)
	fields := FromRequest(request, "2026-0910-abc")
	if fields.Route != "/api/sessions/2026-0910-abc/turns" {
		t.Errorf("route = %q", fields.Route)
	}
	if fields.SessionID != "2026-0910-abc" {
		t.Errorf("session id = %q", fields.SessionID)
	}
	if fields := FromRequest(nil, "abc"); fields.SessionID != "abc" || fields.Route != "" {
		t.Errorf("nil request produced %+v", fields)
	}
}
