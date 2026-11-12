package consumer

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

// Run terminal facts.
//
// The runner appends run_end to the session history and that stays the record
// of what happened in the conversation. The same conclusion is also written
// here, to the database, because settlement is not a conversation concern: any
// process must be able to learn that a run ended, and what it ended as, without
// polling the one process that happens to own the history file.
//
// This table is the durable half of that. It is written inside the transaction
// that consumes the history entry, so it can never point at a run_end that did
// not land, and its primary key makes the write idempotent across restarts and
// duplicate deliveries.

// RunTerminalSchema is the create statement for session_run_terminals.
//
// Written once here rather than in two places: the identity of this table is
// shared by every settle-owner, and a second copy that drifts would fail on one
// writer without anything noticing.
const RunTerminalSchema = `CREATE TABLE IF NOT EXISTS session_run_terminals (
	session_id TEXT NOT NULL,
	run_id TEXT NOT NULL,
	status TEXT NOT NULL,
	finish_reason TEXT NOT NULL DEFAULT '',
	log_seq BIGINT NOT NULL DEFAULT 0,
	terminated_at TEXT NOT NULL,
	PRIMARY KEY(session_id, run_id))`

const runTerminalIndex = `CREATE INDEX IF NOT EXISTS session_run_terminals_status
	ON session_run_terminals(status, terminated_at)`

// Terminal statuses, matching the run_end status vocabulary. Anything else is
// rejected rather than stored: a status this binary does not understand means a
// newer runner wrote the entry, and storing it would make every reader
// interpret a value it cannot handle.
const (
	terminalCompleted       = "completed"
	terminalFailed          = "failed"
	terminalInterrupted     = "interrupted"
	terminalWaitingForInput = "waiting_for_input"
)

// RunTerminal is one recorded run end.
type RunTerminal struct {
	SessionID    string
	RunID        string
	Status       string
	FinishReason string
	LogSeq       uint64
	TerminatedAt string
}

// recordRunTerminal writes the durable end-of-run fact for one history entry.
//
// Compaction control records are skipped because they do not change whether the
// conversation is running — the same rule BusinessRunStatus applies for the
// sessions row.
func recordRunTerminal(ctx context.Context, tx *sql.Tx, bind func(int) string, sessionID string, entry sessions.Entry) error {
	var runID string
	_ = json.Unmarshal(entry.Extra["run_id"], &runID)
	status := sessions.BusinessRunStatus(entry)
	if runID == "" || status == "" {
		return nil
	}
	switch status {
	case terminalCompleted, terminalFailed, terminalInterrupted, terminalWaitingForInput:
	default:
		return fmt.Errorf("run_terminal: unsupported status %q", status)
	}
	var finishReason string
	_ = json.Unmarshal(entry.Extra["finish_reason"], &finishReason)
	terminatedAt := entry.Timestamp
	if terminatedAt == "" {
		terminatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	}
	_, err := tx.ExecContext(ctx,
		`INSERT INTO session_run_terminals(session_id,run_id,status,finish_reason,log_seq,terminated_at) VALUES (`+
			bind(1)+`,`+bind(2)+`,`+bind(3)+`,`+bind(4)+`,`+bind(5)+`,`+bind(6)+`)
		ON CONFLICT(session_id,run_id) DO NOTHING`,
		sessionID, runID, status, finishReason, entry.LogSeq, terminatedAt)
	return err
}

// ReadRunTerminal returns the recorded end of a run, or nil while the run has
// not ended. A missing row is not a failure: it is the normal state of a run
// that is still going, and of every run that predates this table.
func ReadRunTerminal(ctx context.Context, database *sql.DB, postgres bool, sessionID, runID string) (*RunTerminal, error) {
	query := `SELECT session_id,run_id,status,finish_reason,log_seq,terminated_at
		FROM session_run_terminals WHERE session_id=` + bindArg(postgres, 1) + ` AND run_id=` + bindArg(postgres, 2)
	var terminal RunTerminal
	err := database.QueryRowContext(ctx, query, sessionID, runID).Scan(&terminal.SessionID, &terminal.RunID,
		&terminal.Status, &terminal.FinishReason, &terminal.LogSeq, &terminal.TerminatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &terminal, nil
}

// EndedRuns returns the ended runs whose settlement is still outstanding: the
// waiter for that run has not been settled yet.
//
// There is no lease here. A claim with an expiry would need a column to record
// who holds it, and this table's only job is to say whether somebody still
// intends to settle — who does it is decided by the conditional update that
// turns the business row terminal, not by a recorded owner.
//
// ownerPrefix selects one business owner ("board:", "scheduler:", ...); an
// empty prefix returns every owner.
//
// Newest first, so a backlog drains in the order users are waiting on.
func EndedRuns(ctx context.Context, database *sql.DB, postgres bool, ownerPrefix string) ([]RunTerminal, error) {
	query := `SELECT t.session_id, t.run_id, t.status, t.finish_reason, t.log_seq, t.terminated_at
		FROM session_run_waiters w
		JOIN session_run_terminals t ON t.session_id = w.session_id AND t.run_id = w.run_id
		WHERE w.state = 'waiting'
		  AND w.owner LIKE ` + bindArg(postgres, 1) + `
		ORDER BY t.terminated_at DESC`
	rows, err := database.QueryContext(ctx, query, ownerPrefix+"%")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ended := make([]RunTerminal, 0)
	for rows.Next() {
		var terminal RunTerminal
		if err := rows.Scan(&terminal.SessionID, &terminal.RunID, &terminal.Status,
			&terminal.FinishReason, &terminal.LogSeq, &terminal.TerminatedAt); err != nil {
			return nil, err
		}
		ended = append(ended, terminal)
	}
	return ended, rows.Err()
}

func bindArg(postgres bool, n int) string {
	if !postgres {
		return "?"
	}
	return fmt.Sprintf("$%d", n)
}
