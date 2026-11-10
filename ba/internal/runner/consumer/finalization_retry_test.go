package consumer

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

func TestFinalizationRetryPersistence(t *testing.T) {
	for _, pg := range []bool{false, true} {
		name := "sqlite"
		if pg {
			name = "postgres"
		}
		t.Run(name, func(t *testing.T) {
			var c Consumer
			if pg {
				c = pgFixture(t)
			} else {
				c, _ = fixture(t)
			}
			ctx := context.Background()
			if _, err := c.DB.Exec(`INSERT INTO session_event_progress VALUES('s1',0,0,0,'','')`); err != nil {
				t.Fatal(err)
			}
			for _, tc := range []struct {
				category  string
				retryable bool
				delay     time.Duration
			}{
				{"model_not_found", false, time.Hour}, {"rate_limit", true, 30 * time.Second}, {"upstream_unavailable", true, 30 * time.Second},
			} {
				t.Run(tc.category, func(t *testing.T) {
					payload, _ := json.Marshal(Finalization{SessionID: "s1", RunID: tc.category, Task: "memory"})
					_, err := c.DB.Exec(`INSERT INTO session_pending_finalization(session_id,run_id,payload) VALUES (`+c.bind(1)+`,`+c.bind(2)+`,`+c.bind(3)+`)`, "s1", tc.category, string(payload))
					if err != nil {
						t.Fatal(err)
					}
					now := time.Now()
					var calls atomic.Int32
					var effects atomic.Int32
					newFinalizer := func() *Finalizer {
						return &Finalizer{Consumer: c, Now: func() time.Time { return now }, Generate: func(context.Context, Finalization) (FinalizationResult, error) {
							if calls.Add(1) == 1 {
								return FinalizationResult{}, &FinalizationFailure{Category: tc.category, Retryable: tc.retryable}
							}
							return FinalizationResult{}, nil
						}, ApplyTx: func(context.Context, *sql.Tx, Finalization, FinalizationResult) error { effects.Add(1); return nil }}
					}
					f := newFinalizer()
					if err = f.Process(ctx, "s1", tc.category); err == nil {
						t.Fatal("expected classified failure")
					}
					var attempts int
					var next int64
					var category string
					if err = c.DB.QueryRow(`SELECT attempts,next_attempt_at,error_category FROM session_finalization_retry WHERE run_id=`+c.bind(1), tc.category).Scan(&attempts, &next, &category); err != nil {
						t.Fatal(err)
					}
					if attempts != 1 || category != tc.category || next != now.Add(tc.delay).UnixMilli() {
						t.Fatalf("retry=%d %d %s", attempts, next, category)
					}
					f = newFinalizer() // restart: in-memory state cannot bypass persisted due time
					for i := 0; i < 30; i++ {
						now = now.Add(2 * time.Second)
						_ = f.Process(ctx, "s1", tc.category)
					}
					// Transient failures can recover on the first due retry; deterministic
					// failures remain pending throughout sixty seconds of periodic attempts.
					expected := int32(1)
					if tc.retryable {
						expected = 2
					}
					if calls.Load() != expected {
						t.Fatalf("calls=%d want %d", calls.Load(), expected)
					}
					now = time.UnixMilli(next)
					if err = f.Process(ctx, "s1", tc.category); err != nil {
						t.Fatal(err)
					}
					if calls.Load() != 2 || effects.Load() != 1 {
						t.Fatalf("calls=%d effects=%d", calls.Load(), effects.Load())
					}
				})
			}
		})
	}
}

func TestFinalizationBackoffBound(t *testing.T) {
	if finalizationRetryDelay(2, true) != time.Minute || finalizationRetryDelay(1000, true) != 30*time.Minute {
		t.Fatal("unbounded or incorrect backoff")
	}
}

func TestFinalizationRetryLease(t *testing.T) {
	for _, pg := range []bool{false, true} {
		name := "sqlite"
		if pg {
			name = "postgres"
		}
		t.Run(name, func(t *testing.T) {
			var c Consumer
			if pg {
				c = pgFixture(t)
			} else {
				c, _ = fixture(t)
			}
			ctx := context.Background()
			job := Finalization{SessionID: "s1", RunID: "lease", Task: "memory"}
			payload, _ := json.Marshal(job)
			if _, err := c.DB.Exec(`INSERT INTO session_pending_finalization(session_id,run_id,payload) VALUES (`+c.bind(1)+`,`+c.bind(2)+`,`+c.bind(3)+`)`, "s1", "lease", string(payload)); err != nil {
				t.Fatal(err)
			}
			now := time.Now()
			first := &Finalizer{Consumer: c, Now: func() time.Time { return now }}
			second := &Finalizer{Consumer: c, Now: first.Now}
			attempts, lease, err := first.claimGeneration(ctx, job, string(payload))
			if err != nil {
				t.Fatal(err)
			}
			if _, _, err = second.claimGeneration(ctx, job, string(payload)); !errors.Is(err, ErrFinalizationDeferred) {
				t.Fatalf("second lease: %v", err)
			}
			// Simulate a crashed owner. The lease expires without deleting frozen input.
			now = now.Add(12 * time.Minute)
			_, newLease, err := second.claimGeneration(ctx, job, string(payload))
			if err != nil {
				t.Fatal(err)
			}
			if err = first.recordGenerationFailure(job, attempts, lease, &FinalizationFailure{Category: "model_not_found"}); err != nil {
				t.Fatal(err)
			}
			var next int64
			if err = c.DB.QueryRow(`SELECT next_attempt_at FROM session_finalization_retry`).Scan(&next); err != nil {
				t.Fatal(err)
			}
			if next != newLease {
				t.Fatal("expired owner overwrote new lease")
			}
		})
	}
}
