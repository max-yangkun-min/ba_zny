// Package consumer applies durable runner records to the server database.
// The internal runner service owns its durable-progress transaction.
package consumer

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sync/errgroup"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

var ErrLogGap = errors.New("session history has an uncovered log sequence gap")

type Consumer struct {
	DB           *sql.DB
	Workspace    string
	Postgres     bool
	ApplyBatchTx func(context.Context, *sql.Tx, string, []sessions.Entry) error
	ApplyTx      func(context.Context, *sql.Tx, string, sessions.Entry, func() (sessions.History, error)) error
	RebuildTx    func(context.Context, *sql.Tx, string, sessions.History) error
	OnError      func(error)
	AfterConsume func(context.Context, string, []sessions.Entry) error
}

func (c Consumer) bind(n int) string {
	if c.Postgres {
		return fmt.Sprintf("$%d", n)
	}
	return "?"
}
func (c Consumer) EnsureSchema(ctx context.Context) error {
	for _, query := range []string{
		`CREATE TABLE IF NOT EXISTS session_event_progress (session_id TEXT PRIMARY KEY, log_seq BIGINT NOT NULL, byte_offset BIGINT NOT NULL, physical_line BIGINT NOT NULL, file_id TEXT NOT NULL, consumed_at TEXT NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS session_pending_finalization (session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, run_id TEXT NOT NULL, payload TEXT NOT NULL, result TEXT NOT NULL DEFAULT '', PRIMARY KEY(session_id,run_id))`,
		`CREATE TABLE IF NOT EXISTS session_memory_index_pending (memory_id BIGINT PRIMARY KEY, payload TEXT NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS session_run_waiters (session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, run_id TEXT NOT NULL, owner TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'waiting', PRIMARY KEY(session_id,run_id))`,
		`CREATE TABLE IF NOT EXISTS session_event_scan (id INTEGER PRIMARY KEY CHECK (id=1), scanned_at TEXT NOT NULL)`,
	} {
		if _, err := c.DB.ExecContext(ctx, query); err != nil {
			return err
		}
	}
	return nil
}
func (c Consumer) ReadProgress(ctx context.Context, sid string) (uint64, error) {
	var seq int64
	err := c.DB.QueryRowContext(ctx, `SELECT log_seq FROM session_event_progress WHERE session_id=`+c.bind(1), sid).Scan(&seq)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	return uint64(seq), err
}
func (c Consumer) Consume(ctx context.Context, sid string) (resultErr error) {
	var consumed []sessions.Entry
	defer func() {
		if resultErr == nil && c.AfterConsume != nil {
			resultErr = c.AfterConsume(ctx, sid, consumed)
		}
	}()
	if _, err := runner.HistoryRoot(c.Workspace, sid); err != nil {
		return err
	}
	var offset, physicalLine int64
	var fileID string
	err := c.DB.QueryRowContext(ctx, `SELECT byte_offset,physical_line,file_id FROM session_event_progress WHERE session_id=`+c.bind(1), sid).Scan(&offset, &physicalLine, &fileID)
	if err == nil {
		entries, nextOffset, nextLine, nextFileID, readErr := sessions.ReadRootMetadataEntriesAfterAt(c.Workspace, sid, offset, uint64(physicalLine), fileID)
		if readErr != nil {
			return readErr
		}
		if len(entries) == 0 && nextOffset == offset && nextLine == uint64(physicalLine) && nextFileID == fileID {
			return nil
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	// Changed histories are re-read after locking progress in the original
	// transaction. A readonly probe never commits business effects or a cursor.
	tx, err := c.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, `INSERT INTO session_event_progress (session_id,log_seq,byte_offset,physical_line,file_id,consumed_at) VALUES (`+c.bind(1)+`,0,0,0,'','') ON CONFLICT (session_id) DO NOTHING`, sid); err != nil {
		return err
	}
	query := `SELECT log_seq,byte_offset,physical_line,file_id FROM session_event_progress WHERE session_id=` + c.bind(1)
	if c.Postgres {
		query += " FOR UPDATE"
	}
	var current int64
	if err = tx.QueryRowContext(ctx, query, sid).Scan(&current, &offset, &physicalLine, &fileID); err != nil {
		return err
	}
	entries, nextOffset, nextLine, nextFileID, err := sessions.ReadRootMetadataEntriesAfterAt(c.Workspace, sid, offset, uint64(physicalLine), fileID)
	if err != nil {
		return err
	}
	// A truncate removes a branch in one atomic replacement. Its record is the
	// new epoch boundary; surviving old records must not be replayed as new work.
	var truncate uint64
	var previous uint64
	for _, e := range entries {
		if e.Kind != "truncate" || e.LogSeq <= uint64(current) {
			continue
		}
		var value uint64
		_ = json.Unmarshal(e.Extra["previous_high_log_seq"], &value)
		if value >= previous {
			truncate = e.LogSeq
			previous = value
		}
	}
	if truncate > 0 && previous >= uint64(current) {
		history, readErr := sessions.ReadRootMetadataAt(c.Workspace, sid)
		if readErr != nil {
			return readErr
		}
		// Retained control records still describe the current run state even when
		// their old sequence numbers are below the new epoch boundary.
		for _, entry := range history.Entries {
			if entry.LogSeq >= truncate {
				break
			}
			if entry.Kind == "run_start" || entry.Kind == "run_end" {
				if err = c.applyState(ctx, tx, sid, entry); err != nil {
					return err
				}
			}
		}
		if err = c.pruneFinalizations(ctx, tx, sid, history); err != nil {
			return err
		}
		if c.RebuildTx != nil {
			if err = c.RebuildTx(ctx, tx, sid, history); err != nil {
				return err
			}
		}
		current = int64(truncate) - 1
	}
	// One metadata snapshot for this transaction, shared by finalization and
	// business projection. Catch-up can contain many old run ends.
	var metadata sessions.History
	var metadataErr error
	metadataRead := false
	readMetadata := func() (sessions.History, error) {
		if !metadataRead {
			metadata, metadataErr = sessions.ReadRootMetadataAt(c.Workspace, sid)
			metadataRead = true
		}
		return metadata, metadataErr
	}
	invalidateSearch := false
	var batch []sessions.Entry
	for _, entry := range entries {
		if entry.LogSeq <= uint64(current) {
			continue
		}
		if truncate > 0 && entry.LogSeq < truncate {
			continue
		}
		if entry.LogSeq != uint64(current)+1 {
			if entry.LogSeq > uint64(current) && entry.LogSeq-uint64(current)-1 <= entry.SkippedLinesBefore() {
				// Skipped physical lines can occupy cursor positions even when the
				// next readable record has a stored sequence number.
				current = int64(entry.LogSeq) - 1
			} else {
				return fmt.Errorf("%w: session %s expected %d got %d", ErrLogGap, sid, current+1, entry.LogSeq)
			}
		}
		if entry.Kind == "message" || entry.Kind == "truncate" || entry.Kind == "workspace_change" {
			invalidateSearch = true
		}
		if err = c.apply(ctx, tx, sid, entry, readMetadata); err != nil {
			return err
		}
		if c.ApplyTx != nil {
			if err = c.ApplyTx(ctx, tx, sid, entry, readMetadata); err != nil {
				return err
			}
		}
		if c.ApplyBatchTx != nil {
			batch = append(batch, entry)
		}
		if c.AfterConsume != nil {
			consumed = append(consumed, entry)
		}
		current = int64(entry.LogSeq)
	}
	if c.ApplyBatchTx != nil {
		if err := c.ApplyBatchTx(ctx, tx, sid, batch); err != nil {
			return err
		}
	}
	// One invalidation per batch, committed with the cursor. Cold recovery can
	// contain thousands of messages whose cache is already stale.
	if invalidateSearch {
		if _, err = tx.ExecContext(ctx, `UPDATE session_search_documents SET history_signature='' WHERE session_id=`+c.bind(1)+` AND history_signature<>''`, sid); err != nil {
			return err
		}
	}
	if _, err = tx.ExecContext(ctx, `UPDATE session_event_progress SET log_seq=`+c.bind(1)+`,byte_offset=`+c.bind(2)+`,physical_line=`+c.bind(3)+`,file_id=`+c.bind(4)+`,consumed_at=`+c.bind(5)+` WHERE session_id=`+c.bind(6), current, nextOffset, nextLine, nextFileID, time.Now().UTC().Format(time.RFC3339Nano), sid); err != nil {
		return err
	}
	return tx.Commit()
}
func (c Consumer) apply(ctx context.Context, tx *sql.Tx, sid string, e sessions.Entry, readMetadata func() (sessions.History, error)) error {
	if err := c.applyState(ctx, tx, sid, e); err != nil {
		return err
	}
	if e.Kind == "run_end" && sessions.BusinessRunStatus(e) != "" {
		return c.enqueueFinalization(ctx, tx, sid, e, readMetadata)
	}
	return nil
}

func (c Consumer) applyState(ctx context.Context, tx *sql.Tx, sid string, e sessions.Entry) error {
	now := time.Now().UTC().Format(time.RFC3339Nano)
	switch e.Kind {
	case "run_start":
		if sessions.BusinessRunStatus(e) == "" {
			return nil
		}
		_, err := tx.ExecContext(ctx, `UPDATE sessions SET status='running',updated_at=`+c.bind(1)+` WHERE id=`+c.bind(2), now, sid)
		return err
	case "run_end":
		status := sessions.BusinessRunStatus(e)
		if status == "" {
			return nil
		}
		switch status {
		case "completed", "failed", "interrupted", "waiting_for_input":
		default:
			return fmt.Errorf("invalid run status %q", status)
		}
		_, err := tx.ExecContext(ctx, `UPDATE sessions SET status=`+c.bind(1)+`,updated_at=`+c.bind(2)+` WHERE id=`+c.bind(3), status, now, sid)
		return err
	}
	return nil
}

// Reconcile checks both nonterminal sessions and histories changed since the
// previous complete scan. The checkpoint is the scan start, so writes during
// this scan are considered again at the next start.
func (c Consumer) Reconcile(ctx context.Context) error {
	// Schema preparation belongs to the daemon worker, before scanning.
	started := time.Now().UTC()
	var since string
	err := c.DB.QueryRowContext(ctx, `SELECT scanned_at FROM session_event_scan WHERE id=1`).Scan(&since)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	cutoff, _ := time.Parse(time.RFC3339Nano, since)
	rows, err := c.DB.QueryContext(ctx, `SELECT id,status FROM sessions`)
	if err != nil {
		return err
	}
	type item struct{ sid, status string }
	var items []item
	for rows.Next() {
		var v item
		if err = rows.Scan(&v.sid, &v.status); err != nil {
			rows.Close()
			return err
		}
		items = append(items, v)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	// Independent sessions retain their own progress transaction. Bound cold
	// catch-up concurrency so thousands of histories do not serialize PG IO
	// or exhaust the pool shared with HTTP requests.
	var work errgroup.Group
	work.SetLimit(8)
	scanErrors := make([]error, len(items))
	for i, v := range items {
		work.Go(func() error {
			// One unreadable session must not block recovery of the others.
			path, err := runner.HistoryRoot(c.Workspace, v.sid)
			if err != nil {
				scanErrors[i] = fmt.Errorf("session %s: %w", v.sid, err)
				return nil
			}
			info, err := os.Stat(filepath.Join(path, "session.jsonl"))
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			if err != nil {
				scanErrors[i] = fmt.Errorf("session %s: %w", v.sid, err)
				return nil
			}
			live := v.status == "created" || v.status == "running" || v.status == "waiting_for_input"
			if !live && info.ModTime().Before(cutoff.Add(-time.Second)) {
				return nil
			}
			if err = c.Consume(ctx, v.sid); err != nil {
				scanErrors[i] = fmt.Errorf("session %s: %w", v.sid, err)
				return nil
			}
			return nil
		})
	}
	_ = work.Wait()
	if err := errors.Join(scanErrors...); err != nil {
		return err
	}
	_, err = c.DB.ExecContext(ctx, `INSERT INTO session_event_scan (id,scanned_at) VALUES (1,`+c.bind(1)+`) ON CONFLICT (id) DO UPDATE SET scanned_at=excluded.scanned_at`, started.Format(time.RFC3339Nano))
	return err
}

// Run consumes Redis notifications as hints. Periodic reconciliation covers
// lost notifications, stream trimming, Redis outages and server restarts.
func (c Consumer) Run(ctx context.Context, r runner.Redis) error {
	if err := c.Reconcile(ctx); err != nil {
		c.report(err)
	}
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for ctx.Err() == nil {
		sub := r.Client.Subscribe(ctx, "runner:events")
		if _, err := sub.Receive(ctx); err != nil {
			sub.Close()
			// Keep reconciling from the log while Redis is down.
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-ticker.C:
				if err := c.Reconcile(ctx); err != nil {
					c.report(err)
				}
			case <-time.After(5 * time.Second):
			}
			continue
		}
		channel := sub.Channel()
		connected := true
		for connected {
			select {
			case <-ctx.Done():
				sub.Close()
				return ctx.Err()
			case <-ticker.C:
				if err := c.Reconcile(ctx); err != nil {
					c.report(err)
				}
			case msg, ok := <-channel:
				if !ok {
					connected = false
					break
				}
				sid := strings.TrimSpace(msg.Payload)
				if sid != "" {
					if err := c.Consume(ctx, sid); err != nil {
						c.report(fmt.Errorf("session %s: %w", sid, err))
					}
				}
			}
		}
		sub.Close()
	}
	return ctx.Err()
}

func (c Consumer) report(err error) {
	if c.OnError != nil {
		c.OnError(err)
	} else {
		log.Printf("runner event consumer: %v", err)
	}
}
