package consumer

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"maps"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

var ErrFinalizationDeferred = errors.New("finalization is waiting for the existing memory review policy")

// Finalization freezes the source branch and plan snapshot. Generation must
// use these records, never the next run's conversation or the server's PLAN.yaml.
type Finalization struct {
	RunStartLogSeq uint64           `json:"run_start_log_seq"`
	RunSpec        json.RawMessage  `json:"run_spec"`
	SessionID      string           `json:"session_id"`
	RunID          string           `json:"run_id"`
	Task           string           `json:"task,omitempty"`
	BranchTip      string           `json:"branch_tip"`
	RunEnd         sessions.Entry   `json:"run_end"`
	Entries        []sessions.Entry `json:"entries"`
}

func (c Consumer) enqueueFinalization(ctx context.Context, tx *sql.Tx, sid string, end sessions.Entry, readMetadata func() (sessions.History, error)) error {
	var runID string
	_ = json.Unmarshal(end.Extra["run_id"], &runID)
	// Legacy malformed controls still update state, but have no source run to finalize.
	if runID == "" {
		return nil
	}
	var waited int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM session_run_waiters WHERE session_id=`+c.bind(1)+` AND run_id=`+c.bind(2), sid, runID).Scan(&waited); err != nil {
		return err
	}
	if waited > 0 {
		return nil
	}
	history, err := readMetadata()
	if err != nil {
		return err
	}
	var prefix []sessions.Entry
	var start *sessions.Entry
	for _, entry := range history.Entries {
		if entry.LogSeq > end.LogSeq {
			break
		}
		prefix = append(prefix, entry)
		var id string
		_ = json.Unmarshal(entry.Extra["run_id"], &id)
		if entry.Kind == "run_start" && id == runID {
			copy := entry
			start = &copy
		}
	}
	if start == nil {
		return nil
	}
	var spec struct {
		Headless bool `json:"headless"`
	}
	if len(start.Extra["run_spec"]) == 0 {
		return nil
	}
	if err = json.Unmarshal(start.Extra["run_spec"], &spec); err != nil {
		return err
	}
	if spec.Headless {
		return nil
	}
	source := sessions.HistoryFromEntries(prefix)
	active := source.ActiveBranchEntries()
	contributed := false
	for _, entry := range active {
		if entry.Kind == "message" && entry.LogSeq > start.LogSeq && (entry.LoopName == "" || entry.LoopName == "root") {
			contributed = true
			break
		}
	}
	// A rewind can occur before run_end. Its abandoned messages must not be
	// replaced with the older branch's conversation when registering work.
	if !contributed {
		return nil
	}
	job := Finalization{SessionID: sid, RunID: runID, BranchTip: source.ActiveBranch, RunEnd: end, RunSpec: start.Extra["run_spec"], RunStartLogSeq: start.LogSeq, Entries: finalizationEntries(active)}
	data, err := json.Marshal(job)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO session_pending_finalization(session_id,run_id,payload) VALUES (`+c.bind(1)+`,`+c.bind(2)+`,`+c.bind(3)+`) ON CONFLICT(session_id,run_id) DO NOTHING`, sid, runID, string(data))
	return err
}

// Generation uses RunSpec for the current configuration and Entries for the
// frozen conversation. Keep control semantics without duplicating every
// run's prompts, tool schemas and credentials in the queue payload.
func finalizationEntries(entries []sessions.Entry) []sessions.Entry {
	result := append([]sessions.Entry(nil), entries...)
	for i, entry := range result {
		if entry.Kind != "run_start" || len(entry.Extra["run_spec"]) == 0 {
			continue
		}
		var control struct {
			Headless    bool   `json:"headless"`
			StartReason string `json:"start_reason,omitempty"`
			BranchTip   string `json:"branch_tip,omitempty"`
		}
		if json.Unmarshal(entry.Extra["run_spec"], &control) != nil {
			continue
		}
		data, _ := json.Marshal(control)
		result[i].Extra = maps.Clone(entry.Extra)
		result[i].Extra["run_spec"] = data
	}
	return result
}

func (c Consumer) pruneFinalizations(ctx context.Context, tx *sql.Tx, sid string, history sessions.History) error {
	rows, err := tx.QueryContext(ctx, `SELECT run_id FROM session_pending_finalization WHERE session_id=`+c.bind(1), sid)
	if err != nil {
		return err
	}
	var pending []string
	for rows.Next() {
		var id string
		if err = rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		pending = append(pending, id)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	retained := map[string]bool{}
	for _, e := range history.Entries {
		if e.Kind == "run_end" {
			var id string
			_ = json.Unmarshal(e.Extra["run_id"], &id)
			retained[id] = true
		}
	}
	for _, id := range pending {
		if !retained[id] {
			if _, err = tx.ExecContext(ctx, `DELETE FROM session_pending_finalization WHERE session_id=`+c.bind(1)+` AND run_id=`+c.bind(2), sid, id); err != nil {
				return err
			}
		}
	}
	return nil
}

// FinalizationResult contains only computed output. Generate must have no
// durable side effects; same-database business effects belong in ApplyTx.
// Record command IDs are deterministic so a crash between log/Redis and SQL
// commit cannot append a second copy. Empty results are also persisted.
type FinalizationResult struct {
	Records  []sessions.Entry `json:"records,omitempty"`
	NextTask string           `json:"next_task,omitempty"`
	Data     json.RawMessage  `json:"data,omitempty"`
}

type Finalizer struct {
	Consumer
	Writes   runner.HistoryWrites
	Generate func(context.Context, Finalization) (FinalizationResult, error)
	ApplyTx  func(context.Context, *sql.Tx, Finalization, FinalizationResult) error
	Filter   func(context.Context, Finalization, FinalizationResult) (FinalizationResult, error)
}

// Process handles a single job. PG row locks serialize competing effects.
// The computed result is committed before effects: recovery reuses it, even
// when generation would produce a different title or memory on a second call.
func (f Finalizer) Process(ctx context.Context, sid, runID string) error {
	if f.Generate == nil || f.ApplyTx == nil {
		return errors.New("finalization generator and business transaction are required")
	}
	if err := f.generateResult(ctx, sid, runID); err != nil {
		return err
	}
	conn, err := f.DB.Conn(ctx)
	if err != nil {
		return err
	}
	var tx *sql.Tx
	var guard *sessions.HistoryGuard
	defer func() {
		if tx != nil {
			tx.Rollback()
		}
		// Cancellation can start database/sql's own rollback. Conn.Close waits
		// for that rollback even when Tx.Rollback already returns ErrTxDone.
		conn.Close()
		if guard != nil {
			guard.Close()
		}
	}()
	tx, err = conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	// Only the effects phase locks progress. A slow model must not block normal
	// run_start/run_end consumption. Lock order matches the consumer.
	if f.Postgres {
		var seq int64
		if err = tx.QueryRowContext(ctx, `SELECT log_seq FROM session_event_progress WHERE session_id=$1 FOR UPDATE`, sid).Scan(&seq); err != nil {
			return err
		}
	}
	job, output, ready, err := f.readJob(ctx, tx, sid, runID)
	if err != nil || !ready {
		return err
	}
	if f.Filter != nil {
		output, err = f.Filter(ctx, job, output)
		if err != nil {
			return err
		}
	}
	for i, record := range output.Records {
		_, err = f.Writes.Submit(ctx, sid, fmt.Sprintf("finalize:%s:%s:%d", runID, job.Task, i), "AppendRecord", runner.HistoryWrite{Record: record, RunID: runID, BranchTip: &job.BranchTip})
		if err != nil {
			return err
		}
	}
	// Acquire after Submit so no history write re-enters the guard. Never
	// wait while holding SQL row locks: a busy owner leaves the saved result
	// for the next attempt. Followup and memory effects share this boundary.
	guard, err = sessions.TryHistoryGuard(f.Workspace, sid)
	if errors.Is(err, sessions.ErrHistoryBusy) {
		return ErrFinalizationDeferred
	}
	if err != nil {
		return err
	}
	// ApplyTx revalidates its source under the guard, which remains held until
	// the effects transaction has committed or finished rollback.
	if err = f.ApplyTx(ctx, tx, job, output); err != nil {
		return err
	}
	if output.NextTask == "memory" && job.Task != "memory" {
		job.Task = "memory"
		next, err := json.Marshal(job)
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `UPDATE session_pending_finalization SET payload=`+f.bind(1)+`,result='' WHERE session_id=`+f.bind(2)+` AND run_id=`+f.bind(3), string(next), sid, runID)
		if err != nil {
			return err
		}
	} else {
		if _, err = tx.ExecContext(ctx, `DELETE FROM session_pending_finalization WHERE session_id=`+f.bind(1)+` AND run_id=`+f.bind(2), sid, runID); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (f Finalizer) readJob(ctx context.Context, tx *sql.Tx, sid, runID string) (Finalization, FinalizationResult, bool, error) {
	query := `SELECT payload,result FROM session_pending_finalization WHERE session_id=` + f.bind(1) + ` AND run_id=` + f.bind(2)
	if f.Postgres {
		query += ` FOR UPDATE`
	}
	var payload, result string
	var job Finalization
	var output FinalizationResult
	err := tx.QueryRowContext(ctx, query, sid, runID).Scan(&payload, &result)
	if errors.Is(err, sql.ErrNoRows) {
		return job, output, false, nil
	}
	if err != nil {
		return job, output, false, err
	}
	return decodeFinalization(sid, runID, payload, result)
}

func decodeFinalization(sid, runID, payload, result string) (Finalization, FinalizationResult, bool, error) {
	var job Finalization
	var output FinalizationResult
	var err error
	if err = json.Unmarshal([]byte(payload), &job); err != nil {
		return job, output, false, err
	}
	if result != "" {
		err = json.Unmarshal([]byte(result), &output)
	}
	if err == nil && (job.SessionID != sid || job.RunID != runID) {
		err = errors.New("stored finalization source does not match its key")
	}
	// ready distinguishes a persisted empty result from a new memory phase.
	return job, output, result != "", err
}

func (f Finalizer) generateResult(ctx context.Context, sid, runID string) error {
	// Generation performs no durable effects and may wait on a model for a long
	// time. Never retain a transaction/connection here: SQLite has one pooled
	// connection, and PostgreSQL should not retain row locks across model calls.
	var payload, result string
	err := f.DB.QueryRowContext(ctx, `SELECT payload,result FROM session_pending_finalization WHERE session_id=`+f.bind(1)+` AND run_id=`+f.bind(2), sid, runID).Scan(&payload, &result)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	job, _, ready, err := decodeFinalization(sid, runID, payload, result)
	if err != nil || job.RunID == "" {
		return err
	}
	if ready {
		return nil
	}
	output, err := f.Generate(ctx, job)
	if err != nil {
		return err
	}
	data, err := json.Marshal(output)
	if err != nil {
		return err
	}
	// Another worker may have generated this phase, advanced it to memory, or
	// pruned the source meanwhile. First committed result wins; stale pure work
	// is discarded without changing the new phase or resurrecting a deleted job.
	_, err = f.DB.ExecContext(ctx, `UPDATE session_pending_finalization SET result=`+f.bind(1)+` WHERE session_id=`+f.bind(2)+` AND run_id=`+f.bind(3)+` AND payload=`+f.bind(4)+` AND result=''`, string(data), sid, runID, payload)
	return err
}

// Drain is an explicit daemon-only startup/periodic unit, never auto-started.
// One failing job does not prevent the remaining sessions from being finalized.
func (f Finalizer) Drain(ctx context.Context) error {
	rows, err := f.DB.QueryContext(ctx, `SELECT session_id,run_id FROM session_pending_finalization ORDER BY session_id,run_id`)
	if err != nil {
		return err
	}
	var jobs [][2]string
	for rows.Next() {
		var job [2]string
		if err = rows.Scan(&job[0], &job[1]); err != nil {
			rows.Close()
			return err
		}
		jobs = append(jobs, job)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	var failures []error
	for _, job := range jobs {
		if err = f.Process(ctx, job[0], job[1]); err != nil && !errors.Is(err, ErrFinalizationDeferred) {
			failures = append(failures, fmt.Errorf("finalize %s/%s: %w", job[0], job[1], err))
		}
	}
	return errors.Join(failures...)
}
