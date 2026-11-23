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
				{"model_not_found", false, time.Hour},
				{"context_length_exceeded", false, time.Hour},
				{"image_input_unsupported", false, time.Hour},
				{"rate_limit", true, 30 * time.Second},
				{"upstream_unavailable", true, 30 * time.Second},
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
	if finalizationRetryDelay(1, false) != time.Hour || finalizationRetryDelay(10, false) != time.Hour {
		t.Fatal("non-retryable delay must stay at 1h recheck window")
	}
	if finalizationRetryDelay(2, true) != time.Minute || finalizationRetryDelay(1000, true) != 30*time.Minute {
		t.Fatal("unbounded or incorrect backoff")
	}
}

func TestFinalizationRepeatedTransientFailuresCapBackoffAndReturnError(t *testing.T) {
	c, _ := fixture(t)
	ctx := context.Background()
	if _, err := c.DB.Exec(`INSERT INTO session_event_progress VALUES('s1',0,0,0,'','')`); err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(Finalization{SessionID: "s1", RunID: "transient-cap", Task: "memory"})
	if _, err := c.DB.Exec(`INSERT INTO session_pending_finalization(session_id,run_id,payload) VALUES ('s1','transient-cap',?)`, string(payload)); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	var calls atomic.Int32
	f := &Finalizer{
		Consumer: c,
		Now:      func() time.Time { return now },
		Generate: func(context.Context, Finalization) (FinalizationResult, error) {
			calls.Add(1)
			return FinalizationResult{}, &FinalizationFailure{Category: "upstream_unavailable", Retryable: true}
		},
		ApplyTx: func(context.Context, *sql.Tx, Finalization, FinalizationResult) error { return nil },
	}
	wantDelays := []time.Duration{
		30 * time.Second,
		1 * time.Minute,
		2 * time.Minute,
		4 * time.Minute,
		8 * time.Minute,
		16 * time.Minute,
		30 * time.Minute,
		30 * time.Minute,
	}
	for idx, wantDelay := range wantDelays {
		err := f.Process(ctx, "s1", "transient-cap")
		var classified *FinalizationFailure
		if !errors.As(err, &classified) || classified.Category != "upstream_unavailable" {
			t.Fatalf("attempt %d err=%v, want FinalizationFailure(upstream_unavailable)", idx+1, err)
		}
		var attempts int
		var next int64
		if err := c.DB.QueryRow(`SELECT attempts,next_attempt_at FROM session_finalization_retry WHERE run_id='transient-cap'`).Scan(&attempts, &next); err != nil {
			t.Fatal(err)
		}
		if attempts != idx+1 || next != now.Add(wantDelay).UnixMilli() {
			t.Fatalf("attempt %d got attempts=%d delay=%v, want delay=%v", idx+1, attempts, time.Duration(next-now.UnixMilli())*time.Millisecond, wantDelay)
		}
		now = time.UnixMilli(next)
	}
	if int(calls.Load()) != len(wantDelays) {
		t.Fatalf("calls=%d, want %d", calls.Load(), len(wantDelays))
	}
}

func TestFinalizationCallerCancellationStopsImmediately(t *testing.T) {
	c, _ := fixture(t)
	if _, err := c.DB.Exec(`INSERT INTO session_event_progress VALUES('s1',0,0,0,'','')`); err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(Finalization{SessionID: "s1", RunID: "cancel-run", Task: "memory"})
	if _, err := c.DB.Exec(`INSERT INTO session_pending_finalization(session_id,run_id,payload) VALUES ('s1','cancel-run',?)`, string(payload)); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	started := make(chan struct{})
	ctx, cancel := context.WithCancel(context.Background())
	f := &Finalizer{
		Consumer: c,
		Now:      func() time.Time { return now },
		Generate: func(genCtx context.Context, _ Finalization) (FinalizationResult, error) {
			close(started)
			<-genCtx.Done()
			return FinalizationResult{}, genCtx.Err()
		},
		ApplyTx: func(context.Context, *sql.Tx, Finalization, FinalizationResult) error { return nil },
	}
	done := make(chan error, 1)
	go func() {
		done <- f.Process(ctx, "s1", "cancel-run")
	}()
	<-started
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err=%v, want context.Canceled", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Process hung after caller cancellation")
	}
	var attempts int
	var next int64
	if err := c.DB.QueryRow(`SELECT attempts,next_attempt_at FROM session_finalization_retry WHERE run_id='cancel-run'`).Scan(&attempts, &next); err != nil {
		t.Fatal(err)
	}
	if attempts != 1 || next != now.Add(30*time.Second).UnixMilli() {
		t.Fatalf("cancelled attempt persisted attempts=%d next_offset=%v", attempts, time.Duration(next-now.UnixMilli())*time.Millisecond)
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

func TestDrainDefersMemoryWithoutBlockingOtherPhases(t *testing.T) {
	for _, name := range []string{"sqlite", "postgres"} {
		t.Run(name, func(t *testing.T) {
			var c Consumer
			if name == "postgres" {
				c = pgFixture(t)
			} else {
				c, _ = fixture(t)
			}
			if _, err := c.DB.Exec(`INSERT INTO session_event_progress VALUES('s1',0,0,0,'','')`); err != nil {
				t.Fatal(err)
			}
			now := time.Unix(100, 0)
			for _, id := range []string{"waiting", "saved"} {
				payload, _ := json.Marshal(Finalization{SessionID: "s1", RunID: id, Task: "memory"})
				result := ""
				if id == "saved" {
					result = "{}"
				}
				if _, err := c.DB.Exec(`INSERT INTO session_pending_finalization(session_id,run_id,payload,result) VALUES ('s1',`+c.bind(1)+`,`+c.bind(2)+`,`+c.bind(3)+`)`, id, string(payload), result); err != nil {
					t.Fatal(err)
				}
				if _, err := c.DB.Exec(`INSERT INTO session_finalization_retry(session_id,run_id,task,next_attempt_at) VALUES ('s1',`+c.bind(1)+`,`+c.bind(2)+`,`+c.bind(3)+`)`, id, map[string]string{"waiting": "", "saved": "memory"}[id], now.Add(time.Hour).UnixMilli()); err != nil {
					t.Fatal(err)
				}
			}

			ctx := context.Background()
			newFinalizer := func() *Finalizer {
				return &Finalizer{Consumer: c, Now: func() time.Time { return now }}
			}
			f := newFinalizer()
			calls, applied := 0, 0
			f.Generate = func(_ context.Context, job Finalization) (FinalizationResult, error) {
				if job.RunID != "waiting" {
					t.Errorf("regenerated saved result for %s", job.RunID)
				}
				calls++
				if calls == 1 {
					return FinalizationResult{}, ErrFinalizationDeferred
				}
				return FinalizationResult{}, nil
			}
			f.ApplyTx = func(context.Context, *sql.Tx, Finalization, FinalizationResult) error {
				applied++
				return nil
			}
			if err := f.Drain(ctx); err != nil {
				t.Fatal(err)
			}
			if calls != 1 || applied != 1 {
				t.Fatalf("initial sweep: generate=%d apply=%d", calls, applied)
			}
			var attempts int
			var next int64
			var category string
			if err := c.DB.QueryRow(`SELECT attempts,next_attempt_at,error_category FROM session_finalization_retry WHERE run_id='waiting' AND task='memory'`).Scan(&attempts, &next, &category); err != nil {
				t.Fatal(err)
			}
			if attempts != 0 || next != now.Add(30*time.Second).UnixMilli() || category != "" {
				t.Fatalf("deferred retry: attempts=%d next=%d category=%q", attempts, next, category)
			}

			// If the cooling job reaches Process, decoding this payload fails.
			var payload string
			if err := c.DB.QueryRow(`SELECT payload FROM session_pending_finalization WHERE run_id='waiting'`).Scan(&payload); err != nil {
				t.Fatal(err)
			}
			if _, err := c.DB.Exec(`UPDATE session_pending_finalization SET payload='broken' WHERE run_id='waiting'`); err != nil {
				t.Fatal(err)
			}
			restarted := newFinalizer()
			restarted.Generate, restarted.ApplyTx = f.Generate, f.ApplyTx
			now = now.Add(2 * time.Second)
			if err := restarted.Drain(ctx); err != nil {
				t.Fatalf("cooling job reached Process: %v", err)
			}
			if _, err := c.DB.Exec(`UPDATE session_pending_finalization SET payload=`+c.bind(1)+` WHERE run_id='waiting'`, payload); err != nil {
				t.Fatal(err)
			}
			if err := restarted.Process(ctx, "s1", "waiting"); !errors.Is(err, ErrFinalizationDeferred) {
				t.Fatalf("explicit processing bypassed cooldown: %v", err)
			}
			now = time.UnixMilli(next)
			if err := restarted.Drain(ctx); err != nil {
				t.Fatal(err)
			}
			if calls != 2 || applied != 2 {
				t.Fatalf("due sweep: generate=%d apply=%d", calls, applied)
			}
		})
	}
}
