package diag

import (
	"context"
	"database/sql"
	"encoding/json"
	"log"
	"time"
)

// poolSampleInterval is short enough to place a fault on a timeline and long
// enough that a day of samples stays readable.
const poolSampleInterval = 30 * time.Second

// WatchDBPool periodically records connection pool counters for a *sql.DB.
//
// The gateway runs SQLite with a single open connection, which makes pool
// exhaustion a plausible explanation for any sudden across-the-board failure —
// and an expensive one to guess at, because a goroutine dump only shows the
// instant it was taken. sql.DBStats keeps cumulative counters instead:
// WaitCount and WaitDuration rising means callers really are queuing for a
// connection, and both staying flat rules that out just as firmly. Sampling
// them on a fixed cadence turns "was the pool starved when it broke?" into a
// question the container log already answers.
//
// The counters are read under the pool's own lock and cost nothing measurable
// at this cadence. WatchDBPool returns when ctx is done.
func WatchDBPool(ctx context.Context, database *sql.DB, name string) {
	if database == nil {
		return
	}
	ticker := time.NewTicker(poolSampleInterval)
	defer ticker.Stop()
	var previous sql.DBStats
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			stats := database.Stats()
			logPoolStats(name, stats, previous)
			previous = stats
		}
	}
}

// logPoolStats emits one sample. Deltas are reported alongside the totals so a
// reader can see what happened during this window without diffing by hand.
func logPoolStats(name string, stats, previous sql.DBStats) {
	encoded, _ := json.Marshal(map[string]any{
		"component":          "go",
		"db":                 name,
		"max_open":           stats.MaxOpenConnections,
		"open":               stats.OpenConnections,
		"in_use":             stats.InUse,
		"idle":               stats.Idle,
		"wait_count":         stats.WaitCount,
		"wait_count_delta":   stats.WaitCount - previous.WaitCount,
		"wait_ms":            stats.WaitDuration.Milliseconds(),
		"wait_ms_delta":      (stats.WaitDuration - previous.WaitDuration).Milliseconds(),
		"max_idle_closed":    stats.MaxIdleClosed,
		"max_lifetime_close": stats.MaxLifetimeClosed,
	})
	log.Printf("go_db_pool %s", encoded)
}
