package consumer

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

// FinalizationFailure carries only a normalized category, never provider secrets.
type FinalizationFailure struct {
	Category  string
	Retryable bool
}

func (e *FinalizationFailure) Error() string { return "finalization: " + e.Category }

const finalizationDeferredDelay = 30 * time.Second

func finalizationRetryDelay(attempts int, retryable bool) time.Duration {
	if !retryable {
		return time.Hour
	}
	delay := 30 * time.Second
	for i := 1; i < attempts && delay < 30*time.Minute; i++ {
		delay *= 2
	}
	return min(delay, 30*time.Minute)
}

// claimGeneration commits a lease before network IO. All callers, including
// separate Finalizers and restarted services, observe the same due time.
func (f *Finalizer) claimGeneration(ctx context.Context, job Finalization, payload string) (int, int64, error) {
	tx, err := f.DB.BeginTx(ctx, nil)
	if err != nil {
		return 0, 0, err
	}
	defer tx.Rollback()
	if f.Postgres {
		var current string
		err = tx.QueryRowContext(ctx, `SELECT payload FROM session_pending_finalization WHERE session_id=$1 AND run_id=$2 AND result='' FOR UPDATE`, job.SessionID, job.RunID).Scan(&current)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && current != payload) {
			return 0, 0, ErrFinalizationDeferred
		}
		if err != nil {
			return 0, 0, err
		}
	}
	insert := `INSERT INTO session_finalization_retry(session_id,run_id,task) `
	conflict := ` ON CONFLICT(session_id,run_id,task) DO NOTHING`
	now := f.now().UnixMilli()
	lease := now + (11 * time.Minute).Milliseconds()
	update := `UPDATE session_finalization_retry SET next_attempt_at=` + f.bind(1) + ` WHERE session_id=` + f.bind(2) + ` AND run_id=` + f.bind(3) + ` AND task=` + f.bind(4) + ` AND next_attempt_at<=` + f.bind(5)
	var attempts int
	if f.Postgres {
		// The pending row is locked and the source was checked above.
		_, err = tx.ExecContext(ctx, insert+`VALUES ($1,$2,$3)`+conflict, job.SessionID, job.RunID, job.Task)
		if err != nil {
			return 0, 0, err
		}
		err = tx.QueryRowContext(ctx, update+` RETURNING attempts`, lease, job.SessionID, job.RunID, job.Task, now).Scan(&attempts)
	} else {
		_, err = tx.ExecContext(ctx, insert+`SELECT session_id,run_id,? FROM session_pending_finalization WHERE session_id=? AND run_id=? AND payload=? AND result=''`+conflict, job.Task, job.SessionID, job.RunID, payload)
		if err != nil {
			return 0, 0, err
		}
		err = tx.QueryRowContext(ctx, update+` AND EXISTS (SELECT 1 FROM session_pending_finalization p WHERE p.session_id=session_finalization_retry.session_id AND p.run_id=session_finalization_retry.run_id AND p.payload=? AND p.result='') RETURNING attempts`, lease, job.SessionID, job.RunID, job.Task, now, payload).Scan(&attempts)
	}
	if errors.Is(err, sql.ErrNoRows) {
		return 0, 0, ErrFinalizationDeferred
	}
	if err != nil {
		return 0, 0, err
	}
	return attempts, lease, tx.Commit()
}

func (f *Finalizer) now() time.Time {
	if f.Now != nil {
		return f.Now()
	}
	return time.Now()
}

func (f *Finalizer) recordGenerationFailure(job Finalization, attempts int, lease int64, failure error) error {
	// The request/sweep can have expired. Persist backoff with an independent,
	// bounded context rather than leave a cancelled attempt immediately due.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	category, retryable := "generation_failed", true
	var classified *FinalizationFailure
	if errors.As(failure, &classified) {
		category, retryable = classified.Category, classified.Retryable
	}
	next := f.now().Add(finalizationRetryDelay(attempts+1, retryable)).UnixMilli()
	if errors.Is(failure, ErrFinalizationDeferred) {
		category, next = "", f.now().Add(finalizationDeferredDelay).UnixMilli()
		attempts--
	}
	_, err := f.DB.ExecContext(ctx, `UPDATE session_finalization_retry SET attempts=`+f.bind(1)+`,next_attempt_at=`+f.bind(2)+`,error_category=`+f.bind(3)+` WHERE session_id=`+f.bind(4)+` AND run_id=`+f.bind(5)+` AND task=`+f.bind(6)+` AND next_attempt_at=`+f.bind(7), attempts+1, next, category, job.SessionID, job.RunID, job.Task, lease)
	return err
}
