package sessions

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/stdlib"
	"modernc.org/sqlite"
)

const historyProjectionColumns = `parse_version, file_identity, file_size, file_mtime_ns, file_ctime_ns,
valid_prefix_offset, valid_prefix_line, prefix_head_sha256, prefix_tail_sha256, last_log_seq, epoch,
import_boundary_log_seq, active_branch_tip, message_tip, active_plan_entry_id, active_plan_offset, active_plan_line, active_plan_len,
active_plan_json, partial_tail, strict_error, message_error, updated_at`

func loadProjectionState(ctx context.Context, db *sql.DB, id string) (historyProjectionState, error) {
	return loadProjectionSnapshot(ctx, db, id, nil)
}

func loadProjectionSnapshot(ctx context.Context, db *sql.DB, id string, request *string) (s historyProjectionState, err error) {
	dest := []any{&s.parseVersion, &s.version.identity, &s.version.size, &s.version.modified, &s.version.changed,
		&s.offset, &s.line, &s.head, &s.tail, &s.lastSeq, &s.epoch, &s.boundary, &s.tip, &s.messageTip, &s.planID,
		&s.plan.offset, &s.plan.line, &s.plan.length, &s.planJSON, &s.partialTail, &s.strictError, &s.messageError, &s.updatedAt, &s.stateRevision}
	if request == nil {
		err = db.QueryRowContext(ctx, "SELECT "+historyProjectionColumns+", state_revision FROM session_history_projection WHERE session_id=$1", id).
			Scan(dest...)
		return s, err
	}
	// Keep $1 before $2 for SQLite's positional binding of named parameters.
	err = db.QueryRowContext(ctx, "SELECT "+historyProjectionColumns+`, p.state_revision, e.evidence_json
FROM session_history_projection p
LEFT JOIN session_request_evidence e ON p.session_id=$1 AND e.session_id=p.session_id AND e.client_request_id=$2
WHERE p.session_id=$1`, id, *request).Scan(append(dest, &s.evidenceJSON)...)
	return s, err
}

func writeHistoryProjection(ctx context.Context, db *sql.DB, id string, prior historyProjectionState, update *historyProjectionUpdate) error {
	for retry := 0; ; retry++ {
		err := commitHistoryProjection(ctx, db, id, prior, update)
		var busy *sqlite.Error
		if retry >= 2 || !errors.As(err, &busy) || busy.Code()&255 != 5 {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Duration(retry+1) * 10 * time.Millisecond):
		}
	}
}

func commitHistoryProjection(ctx context.Context, db *sql.DB, id string, prior historyProjectionState, update *historyProjectionUpdate) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, isPgx := db.Driver().(*stdlib.Driver); isPgx {
		// History projection is a derived cache rebuilt from the authoritative
		// JSONL log on disk; avoid synchronous WAL fsync contention on Postgres.
		if _, err := tx.ExecContext(ctx, "SET LOCAL synchronous_commit = off"); err != nil {
			return err
		}
	}
	s := update.state
	args := []any{s.parseVersion, s.version.identity, s.version.size, s.version.modified, s.version.changed,
		s.offset, s.line, s.head, s.tail, s.lastSeq, s.epoch, s.boundary, s.tip, s.messageTip, s.planID,
		s.plan.offset, s.plan.line, s.plan.length, s.planJSON, s.partialTail, s.strictError, s.messageError, s.updatedAt}
	columns := strings.Split(strings.ReplaceAll(historyProjectionColumns, "\n", " "), ", ")
	values := make([]string, len(args))
	changes := make([]string, len(columns))
	for i := range values {
		values[i] = fmt.Sprintf("$%d", i+1)
	}
	// The state row is changed first, so database writers serialize before
	// touching evidence or refs. A stale scan cannot replace newer rows.
	var query string
	if prior.stateRevision == 0 {
		query = "INSERT INTO session_history_projection(" + historyProjectionColumns + ",session_id,state_revision) VALUES (" +
			strings.Join(values, ",") + fmt.Sprintf(",$%d,1) ON CONFLICT(session_id) DO NOTHING", len(args)+1)
		args = append(args, id)
	} else {
		for i, col := range columns {
			changes[i] = col + "=" + values[i]
		}
		query = "UPDATE session_history_projection SET " + strings.Join(changes, ",") +
			fmt.Sprintf(", state_revision=state_revision+1 WHERE session_id=$%d AND state_revision=$%d", len(args)+1, len(args)+2)
		args = append(args, id, prior.stateRevision)
	}
	result, err := tx.ExecContext(ctx, query, args...)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return ErrPathChanged
	}
	if !update.delta {
		for _, table := range []string{"session_request_evidence", "session_history_query_refs"} {
			if _, err := tx.ExecContext(ctx, "DELETE FROM "+table+" WHERE session_id=$1", id); err != nil {
				return err
			}
		}
	}
	for key, evidence := range update.evidence {
		if update.delta {
			var raw string
			err := tx.QueryRowContext(ctx, "SELECT evidence_json FROM session_request_evidence WHERE session_id=$1 AND client_request_id=$2", id, key).Scan(&raw)
			if err == nil {
				var old RequestEvidence
				if err := json.Unmarshal([]byte(raw), &old); err != nil {
					return err
				}
				evidence = mergeProjectionEvidence(old, evidence)
			} else if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
		}
		raw, err := json.Marshal(evidence)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO session_request_evidence (session_id,client_request_id,evidence_json) VALUES ($1,$2,$3)
ON CONFLICT(session_id,client_request_id) DO UPDATE SET evidence_json=excluded.evidence_json`, id, key, string(raw)); err != nil {
			return err
		}
	}
	for start := 0; start < len(update.refs); start += 72 {
		batch := update.refs[start:min(start+72, len(update.refs))]
		bindings := make([]string, len(batch))
		params := make([]any, 0, len(batch)*13)
		for i, r := range batch {
			var slots [13]string
			for j := range slots {
				slots[j] = fmt.Sprintf("$%d", len(params)+j+1)
			}
			bindings[i] = "(" + strings.Join(slots[:], ",") + ")"
			recovery := 0
			if r.group == 1 {
				recovery = 1
			}
			params = append(params, id, r.kind, r.key, r.line, r.offset, r.length, recovery,
				r.group, r.order, r.run, r.inputRun, r.answer, r.linksAnswers)
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO session_history_query_refs (session_id,ref_kind,ref_key,line_seq,byte_offset,byte_len,is_recovery,
response_group,response_order,run_id,input_run_id,is_answer,links_answers) VALUES `+strings.Join(bindings, ","), params...); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func mergeProjectionEvidence(old, next RequestEvidence) RequestEvidence {
	if old.Status == "unknown" {
		return old
	}
	if next.Status == "unknown" {
		return next
	}
	if old.ExecutionID != next.ExecutionID {
		return RequestEvidence{RequestID: next.RequestID, Status: "unknown", Reason: "request_identity_incomplete_or_conflicting"}
	}
	next.PreLLMRejected = next.PreLLMRejected || old.PreLLMRejected
	return next
}
