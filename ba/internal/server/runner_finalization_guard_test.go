package server

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
)

func effectsFinalizerFixture(t *testing.T, pg bool, task string, wrap ...func(driver.Connector) driver.Connector) (consumer.Finalizer, *int) {
	t.Helper()
	c, writes := finalizationFixtureDB(t, pg, wrap...)
	ctx := context.Background()
	appendFinalizationRun(t, c, "r1", true)
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	if task == "memory" {
		f := NewRunnerFinalizer(c, writes, func(context.Context, consumer.Finalization) (consumer.FinalizationResult, error) {
			return consumer.FinalizationResult{NextTask: "memory"}, nil
		})
		if err := f.Process(ctx, "s1", "r1"); err != nil {
			t.Fatal(err)
		}
	}
	generated := 0
	f := NewRunnerFinalizer(c, writes, func(context.Context, consumer.Finalization) (consumer.FinalizationResult, error) {
		generated++
		if task != "memory" {
			return consumer.FinalizationResult{Records: []sessions.Entry{{Kind: "post_chat_followup"}}, Data: json.RawMessage(`{"assistant_entry_id":"r1-assistant","feedback_eligible":true}`)}, nil
		}
		return consumer.FinalizationResult{Data: json.RawMessage(`{"memory_operations":[{"action":"add","type":"experience","content":"old snapshot","source_session":"s1","user_id":"u","scope":"user","owner":"u"}]}`)}, nil
	})
	return f, &generated
}

func finalizationNextClaim(t *testing.T, queue runner.Redis) runner.PendingRun {
	t.Helper()
	ctx := context.Background()
	if err := queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", RunID: "r2", UserID: "u", Kind: "start"}); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v error=%v", claims, err)
	}
	return claims[0]
}

func TestRunnerFinalizationGuardCoversEffectsTransaction(t *testing.T) {
	for _, fixture := range []struct {
		pg   bool
		task string
	}{{false, "memory"}, {true, "memory"}, {false, "followup"}, {true, "followup"}} {
		pg, task := fixture.pg, fixture.task
		for _, outcome := range []string{"commit", "error", "cancel"} {
			t.Run(fmt.Sprintf("pg=%v/%s/%s", pg, task, outcome), func(t *testing.T) {
				f, generated := effectsFinalizerFixture(t, pg, task)
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				claim := finalizationNextClaim(t, f.Writes.Queue)
				reached, release := make(chan struct{}), make(chan struct{})
				apply := f.ApplyTx
				failure := errors.New("effects failed before commit")
				f.ApplyTx = func(ctx context.Context, tx *sql.Tx, job consumer.Finalization, out consumer.FinalizationResult) error {
					if err := apply(ctx, tx, job, out); err != nil {
						return err
					}
					// The real source check and SQL effects have finished. An
					// ApplyTx-local defer would release too soon at this boundary.
					close(reached)
					select {
					case <-release:
					case <-ctx.Done():
						return ctx.Err()
					}
					if outcome == "error" {
						return failure
					}
					return nil
				}
				done := make(chan error, 1)
				go func() { done <- f.Process(ctx, "s1", "r1") }()
				select {
				case <-reached:
				case err := <-done:
					t.Fatalf("effects did not reach barrier: %v", err)
				case <-ctx.Done():
					t.Fatal("effects did not reach barrier")
				}
				handle, err := f.Writes.Queue.StartClaim(ctx, f.Workspace, "runner", 1, claim, json.RawMessage(`{"branch_tip":"r1-assistant"}`))
				if handle != nil {
					_ = handle.End(context.Background(), "interrupted", "test_cleanup")
				}
				if !errors.Is(err, sessions.ErrHistoryBusy) {
					t.Errorf("new run entered before effects commit: handle=%v error=%v", handle != nil, err)
				}
				if outcome == "cancel" {
					cancel()
				}
				close(release)
				err = <-done
				if outcome == "commit" && err != nil || outcome == "error" && !errors.Is(err, failure) || outcome == "cancel" && !errors.Is(err, context.Canceled) {
					t.Fatalf("outcome=%s error=%v", outcome, err)
				}
				guard, err := sessions.TryHistoryGuard(f.Workspace, "s1")
				if err != nil {
					t.Fatalf("effects retained history guard after %s: %v", outcome, err)
				}
				guard.Close()
				want, memory, feedback := 0, 0, 0
				if outcome == "commit" {
					want = 1
					if task == "memory" {
						memory = 1
					} else {
						feedback = 1
					}
				}
				for query, expected := range map[string]int{
					`SELECT COUNT(*) FROM memories`:                                              memory,
					`SELECT COUNT(*) FROM session_memory_index_pending`:                          memory,
					`SELECT COUNT(*) FROM sessions WHERE feedback_eligible_entry_id IS NOT NULL`: feedback,
					`SELECT COUNT(*) FROM session_pending_finalization`:                          1 - want,
				} {
					var actual int
					if err := f.DB.QueryRow(query).Scan(&actual); err != nil || actual != expected {
						t.Fatalf("%s: count=%d want=%d error=%v", query, actual, expected, err)
					}
				}
				f.ApplyTx = apply
				if outcome != "commit" {
					if err = f.Process(context.Background(), "s1", "r1"); err != nil {
						t.Fatal(err)
					}
				}
				if *generated != 1 {
					t.Fatalf("effects retry regenerated memory: %d", *generated)
				}
				handle, err = f.Writes.Queue.StartClaim(context.Background(), f.Workspace, "runner", 1, claim, json.RawMessage(`{"branch_tip":"r1-assistant"}`))
				if err != nil || handle == nil {
					t.Fatalf("new run cannot start after effects: handle=%v error=%v", handle != nil, err)
				}
				if err := handle.End(context.Background(), "interrupted", "test_cleanup"); err != nil {
					t.Fatal(err)
				}
			})
		}
	}
}

func TestRunnerFinalizationBusyGuardDefersSavedEffects(t *testing.T) {
	for _, fixture := range []struct {
		pg   bool
		task string
	}{{false, "memory"}, {true, "memory"}, {false, "followup"}, {true, "followup"}} {
		pg, task := fixture.pg, fixture.task
		t.Run(fmt.Sprintf("pg=%v/%s", pg, task), func(t *testing.T) {
			f, generated := effectsFinalizerFixture(t, pg, task)
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			apply := f.ApplyTx
			f.ApplyTx = func(context.Context, *sql.Tx, consumer.Finalization, consumer.FinalizationResult) error {
				return errors.New("save result before effects retry")
			}
			if err := f.Process(ctx, "s1", "r1"); err == nil {
				t.Fatal("expected effects failure")
			}
			f.ApplyTx = apply
			guard, err := sessions.TryHistoryGuard(f.Workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			defer guard.Close()
			if err := f.Process(ctx, "s1", "r1"); !errors.Is(err, consumer.ErrFinalizationDeferred) {
				t.Fatalf("busy guard must defer saved effects: %v", err)
			}
			// The effects attempt has released its SQL locks despite the busy
			// history owner, so event consumption cannot form a lock-order cycle.
			if err := f.Consumer.Consume(ctx, "s1"); err != nil {
				t.Fatal(err)
			}
			var count int
			if err := f.DB.QueryRow(effectsCountQuery(task)).Scan(&count); err != nil || count != 0 {
				t.Fatalf("deferred effects wrote memory: count=%d error=%v", count, err)
			}
			guard.Close()
			if err := f.Process(ctx, "s1", "r1"); err != nil {
				t.Fatal(err)
			}
			if *generated != 1 {
				t.Fatalf("deferred retry regenerated memory: %d", *generated)
			}
			if err := f.DB.QueryRow(effectsCountQuery(task)).Scan(&count); err != nil || count != 1 {
				t.Fatalf("deferred retry count=%d error=%v", count, err)
			}
		})
	}
}

// The driver barrier delays the actual rollback, not the application callback.
// database/sql has already marked the transaction done when this is reached.
type finalizationRollbackBarrier struct {
	entered chan struct{}
	release chan struct{}
	armed   atomic.Bool
}

type finalizationDSNConnector struct {
	driver driver.Driver
	dsn    string
}

func (c finalizationDSNConnector) Connect(context.Context) (driver.Conn, error) {
	return c.driver.Open(c.dsn)
}
func (c finalizationDSNConnector) Driver() driver.Driver { return c.driver }

type finalizationBarrierConnector struct {
	driver.Connector
	barrier *finalizationRollbackBarrier
}

func (c finalizationBarrierConnector) Connect(ctx context.Context) (driver.Conn, error) {
	conn, err := c.Connector.Connect(ctx)
	if err != nil {
		return nil, err
	}
	return finalizationBarrierConn{conn, c.barrier}, nil
}

type finalizationBarrierConn struct {
	driver.Conn
	barrier *finalizationRollbackBarrier
}

func (c finalizationBarrierConn) BeginTx(ctx context.Context, opts driver.TxOptions) (driver.Tx, error) {
	tx, err := c.Conn.(driver.ConnBeginTx).BeginTx(ctx, opts)
	if err != nil {
		return nil, err
	}
	return finalizationBarrierTx{tx, c.barrier}, nil
}

type finalizationBarrierTx struct {
	driver.Tx
	barrier *finalizationRollbackBarrier
}

func (tx finalizationBarrierTx) Rollback() error {
	if tx.barrier.armed.CompareAndSwap(true, false) {
		close(tx.barrier.entered)
		<-tx.barrier.release
	}
	return tx.Tx.Rollback()
}

func TestRunnerFinalizationGuardWaitsForCancelledDriverRollback(t *testing.T) {
	for _, fixture := range []struct {
		pg   bool
		task string
	}{{false, "memory"}, {true, "memory"}, {false, "followup"}, {true, "followup"}} {
		pg, task := fixture.pg, fixture.task
		t.Run(fmt.Sprintf("pg=%v/%s", pg, task), func(t *testing.T) {
			barrier := &finalizationRollbackBarrier{entered: make(chan struct{}), release: make(chan struct{})}
			release := sync.OnceFunc(func() { close(barrier.release) })
			defer release()
			f, generated := effectsFinalizerFixture(t, pg, task, func(c driver.Connector) driver.Connector {
				return finalizationBarrierConnector{c, barrier}
			})
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			barrier.armed.Store(true)
			returning := make(chan struct{})
			apply := f.ApplyTx
			f.ApplyTx = func(ctx context.Context, tx *sql.Tx, job consumer.Finalization, out consumer.FinalizationResult) error {
				if err := apply(ctx, tx, job, out); err != nil {
					return err
				}
				cancel()
				<-barrier.entered
				// Prove the ordinary deferred Rollback cannot await the driver:
				// the context watcher won, but has not rolled back any SQL yet.
				if err := tx.Rollback(); !errors.Is(err, sql.ErrTxDone) {
					return fmt.Errorf("rollback during driver barrier: %w", err)
				}
				close(returning)
				return ctx.Err()
			}
			done := make(chan error, 1)
			go func() { done <- f.Process(ctx, "s1", "r1") }()
			select {
			case <-returning:
			case err := <-done:
				t.Fatalf("did not enter cancelled driver rollback: %v", err)
			case <-time.After(5 * time.Second):
				t.Fatal("did not enter cancelled driver rollback")
			}
			// The barrier makes rollback indefinitely incomplete. A bounded
			// negative wait detects Process incorrectly finishing cleanup early.
			select {
			case err := <-done:
				release()
				t.Fatalf("Process returned before driver rollback completed: %v", err)
			case <-time.After(50 * time.Millisecond):
			}
			guard, err := sessions.TryHistoryGuard(f.Workspace, "s1")
			if guard != nil {
				guard.Close()
			}
			release()
			if !errors.Is(err, sessions.ErrHistoryBusy) {
				t.Errorf("history guard released during driver rollback: %v", err)
			}
			if err := <-done; !errors.Is(err, context.Canceled) {
				t.Fatalf("original cancellation lost: %v", err)
			}
			f.ApplyTx = apply
			if err := f.Process(context.Background(), "s1", "r1"); err != nil {
				t.Fatal(err)
			}
			var count int
			if err := f.DB.QueryRow(effectsCountQuery(task)).Scan(&count); err != nil || count != 1 || *generated != 1 {
				t.Fatalf("retry count=%d generated=%d error=%v", count, *generated, err)
			}
		})
	}
}

func effectsCountQuery(task string) string {
	if task == "memory" {
		return `SELECT COUNT(*) FROM memories`
	}
	return `SELECT COUNT(*) FROM sessions WHERE feedback_eligible_entry_id IS NOT NULL`
}
