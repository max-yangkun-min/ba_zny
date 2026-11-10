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
	_, err = tx.ExecContext(ctx, `INSERT INTO session_finalization_retry(session_id,run_id,task) SELECT session_id,run_id,`+f.bind(1)+` FROM session_pending_finalization WHERE session_id=`+f.bind(2)+` AND run_id=`+f.bind(3)+` AND payload=`+f.bind(4)+` AND result='' ON CONFLICT(session_id,run_id,task) DO NOTHING`, job.Task, job.SessionID, job.RunID, payload)
	if err != nil {
		return 0, 0, err
	}
	now := f.now().UnixMilli()
	lease := now + (11 * time.Minute).Milliseconds()
	var attempts int
	err = tx.QueryRowContext(ctx, `UPDATE session_finalization_retry SET next_attempt_at=`+f.bind(1)+` WHERE session_id=`+f.bind(2)+` AND run_id=`+f.bind(3)+` AND task=`+f.bind(4)+` AND next_attempt_at<=`+f.bind(5)+` AND EXISTS (SELECT 1 FROM session_pending_finalization p WHERE p.session_id=session_finalization_retry.session_id AND p.run_id=session_finalization_retry.run_id AND p.payload=`+f.bind(6)+` AND p.result='') RETURNING attempts`, lease, job.SessionID, job.RunID, job.Task, now, payload).Scan(&attempts)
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
		category, next = "", 0
		attempts--
	}
	_, err := f.DB.ExecContext(ctx, `UPDATE session_finalization_retry SET attempts=`+f.bind(1)+`,next_attempt_at=`+f.bind(2)+`,error_category=`+f.bind(3)+` WHERE session_id=`+f.bind(4)+` AND run_id=`+f.bind(5)+` AND task=`+f.bind(6)+` AND next_attempt_at=`+f.bind(7), attempts+1, next, category, job.SessionID, job.RunID, job.Task, lease)
	return err
}
