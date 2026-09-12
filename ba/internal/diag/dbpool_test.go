package diag

import (
	"context"
	"database/sql"
	"strings"
	"testing"
	"time"
)

// The pool sample is the evidence that decides whether callers were queuing for
// a connection, so both the totals and the per-window deltas must be present.
func TestPoolStatsReportDeltas(t *testing.T) {
	previous := sql.DBStats{WaitCount: 10, WaitDuration: 2 * time.Second}
	current := sql.DBStats{
		MaxOpenConnections: 1, OpenConnections: 1, InUse: 1,
		WaitCount: 42, WaitDuration: 5 * time.Second,
	}
	output := captureLog(t, func() { logPoolStats("sessions", current, previous) })
	if !strings.HasPrefix(output, "go_db_pool ") {
		t.Fatalf("unexpected event name: %q", output)
	}
	payload := decodePayload(t, strings.TrimSpace(output))
	for field, want := range map[string]float64{
		"wait_count":       42,
		"wait_count_delta": 32,
		"wait_ms":          5000,
		"wait_ms_delta":    3000,
		"max_open":         1,
		"in_use":           1,
	} {
		if got, _ := payload[field].(float64); got != want {
			t.Errorf("%s = %v, want %v", field, got, want)
		}
	}
}

func TestWatchDBPoolReturnsOnNilDatabase(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	go func() { WatchDBPool(ctx, nil, "sessions"); close(done) }()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("WatchDBPool did not return for a nil database")
	}
}
