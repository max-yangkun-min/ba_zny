package consumer

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"maps"
	"sync"
	"time"

	"golang.org/x/sync/errgroup"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

var ErrFinalizationDeferred = errors.New("finalization is waiting for the existing memory review policy")

// Finalization freezes the source branch for generation.
type Finalization struct {
	Version              int              `json:"v,omitempty"`
	RunEndLogSeq         uint64           `json:"run_end_log_seq,omitempty"`
	LastUserTS           string           `json:"last_user_ts,omitempty"`
	Immediate            bool             `json:"immediate,omitempty"`
	RunStartLogSeq       uint64           `json:"run_start_log_seq"`
	RunSpec              json.RawMessage  `json:"run_spec"`
	SessionID            string           `json:"session_id"`
	RunID                string           `json:"run_id"`
	Task                 string           `json:"task,omitempty"`
	BranchTip            string           `json:"branch_tip"`
	RunEnd               sessions.Entry   `json:"run_end"`
	ImportBoundaryLogSeq uint64           `json:"import_boundary_log_seq,omitempty"`
	Entries              []sessions.Entry `json:"entries"`
}

func (c Consumer) enqueueFinalization(ctx context.Context, tx *sql.Tx, sid string, end sessions.Entry, readMetadata func() (sessions.History, error)) error {
	var runID string
	_ = json.Unmarshal(end.Extra["run_id"], &runID)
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
	if start == nil || start.LogSeq <= sessions.ImportBoundaryLogSeq(history) {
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
	if !contributed {
		return nil
	}
	job := Finalization{
		Version: 2, SessionID: sid, RunID: runID, BranchTip: source.ActiveBranch,
		RunEndLogSeq: end.LogSeq, LastUserTS: end.Timestamp,
	}
	data, err := encodeFinalization(job)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO session_pending_finalization(session_id,run_id,payload) VALUES (`+c.bind(1)+`,`+c.bind(2)+`,`+c.bind(3)+`) ON CONFLICT(session_id,run_id) DO NOTHING`, sid, runID, string(data))
	return err
}

func encodeFinalization(job Finalization) ([]byte, error) {
	if job.Version == 2 {
		return json.Marshal(struct {
			Version      int    `json:"v"`
			SessionID    string `json:"session_id"`
			RunID        string `json:"run_id"`
			Task         string `json:"task,omitempty"`
			BranchTip    string `json:"branch_tip"`
			RunEndLogSeq uint64 `json:"run_end_log_seq"`
			LastUserTS   string `json:"last_user_ts"`
			Immediate    bool   `json:"immediate,omitempty"`
		}{job.Version, job.SessionID, job.RunID, job.Task, job.BranchTip, job.RunEndLogSeq, job.LastUserTS, job.Immediate})
	}
	return json.Marshal(job)
}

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
		delete(result[i].Extra, "run_spec_fields")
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
	for _, e := range sessions.EntriesAfterImport(history.Entries) {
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
	Records         []sessions.Entry `json:"records,omitempty"`
	NextTask        string           `json:"next_task,omitempty"`
	ImmediateMemory bool             `json:"immediate_memory,omitempty"`
	Data            json.RawMessage  `json:"data,omitempty"`
	// ApplyState is prepared under the history guard, outside the SQL transaction.
	ApplyState any `json:"-"`
}

type Finalizer struct {
	drainMu     sync.Mutex
	lastSession string
	applyMu     sync.Mutex
	memoryMu    [64]sync.Mutex
	Consumer
	Now          func() time.Time
	Writes       runner.HistoryWrites
	Generate     func(context.Context, Finalization) (FinalizationResult, error)
	ApplyTx      func(context.Context, *sql.Tx, Finalization, FinalizationResult) error
	Filter       func(context.Context, Finalization, FinalizationResult) (FinalizationResult, error)
	AfterCommit  func(context.Context, Finalization, FinalizationResult) error
	PrepareApply func(context.Context, Finalization, FinalizationResult) (FinalizationResult, error)
}

func (f *Finalizer) memoryLock(key string) *sync.Mutex {
	hash := fnv.New32a()
	_, _ = hash.Write([]byte(key))
	return &f.memoryMu[hash.Sum32()%uint32(len(f.memoryMu))]
}

// Process handles a single job. PG row locks serialize competing effects.
// The computed result is committed before effects: recovery reuses it, even
// when generation would produce a different title or memory on a second call.
func (f *Finalizer) Process(ctx context.Context, sid, runID string) error {
	if f.Generate == nil || f.ApplyTx == nil {
		return errors.New("finalization generator and business transaction are required")
	}
	// Memory decisions read shared user state before ApplyTx. Keep that entire
	// read/decide/apply interval serial, just as it was before parallel sweeps.
	var payload, result string
	if err := f.DB.QueryRowContext(ctx, `SELECT payload,result FROM session_pending_finalization WHERE session_id=`+f.bind(1)+` AND run_id=`+f.bind(2), sid, runID).Scan(&payload, &result); errors.Is(err, sql.ErrNoRows) {
		return nil
	} else if err != nil {
		return err
	}
	job, _, ready, err := decodeFinalization(sid, runID, payload, result)
	if err != nil {
		return err
	}
	if job.Task == "memory" {
		if !ready && job.Version == 2 && !job.Immediate {
			if started, err := time.Parse(time.RFC3339Nano, job.LastUserTS); err == nil && f.now().Before(started.Add(10*time.Minute)) {
				return ErrFinalizationDeferred
			}
		}
		var owner sql.NullString
		err := f.DB.QueryRowContext(ctx, `SELECT user_id FROM sessions WHERE id=`+f.bind(1), sid).Scan(&owner)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		key := owner.String
		if key == "" {
			key = sid
		}
		lock := f.memoryLock(key)
		lock.Lock()
		defer lock.Unlock()
	}
	if err := f.generateResult(ctx, job, payload, ready); err != nil {
		return err
	}
	// PostgreSQL serializes effects for each session with row locks.
	if !f.Postgres {
		f.applyMu.Lock()
		defer f.applyMu.Unlock()
	}
	// Refresh the persisted result after generation, then decode outside SQL locks.
	var savedPayload, savedResult string
	err = f.DB.QueryRowContext(ctx, `SELECT payload,result FROM session_pending_finalization WHERE session_id=`+f.bind(1)+` AND run_id=`+f.bind(2), sid, runID).Scan(&savedPayload, &savedResult)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	job, output, ready, err := decodeFinalization(sid, runID, savedPayload, savedResult)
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
	guard, err := sessions.TryHistoryGuard(f.Workspace, sid)
	if errors.Is(err, sessions.ErrHistoryBusy) {
		return ErrFinalizationDeferred
	}
	if err != nil {
		return err
	}
	defer guard.Close()
	if f.PrepareApply != nil {
		output, err = f.PrepareApply(ctx, job, output)
		if err != nil {
			return err
		}
	}
	var nextPayload []byte
	if output.NextTask == "memory" && job.Task != "memory" {
		next := job
		next.Task = "memory"
		next.Immediate = output.ImmediateMemory
		nextPayload, err = encodeFinalization(next)
		if err != nil {
			return err
		}
	}
	conn, err := f.DB.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if f.Postgres {
		var seq int64
		if err = tx.QueryRowContext(ctx, `SELECT log_seq FROM session_event_progress WHERE session_id=$1 FOR UPDATE`, sid).Scan(&seq); err != nil {
			return err
		}
	}
	query := `SELECT payload,result FROM session_pending_finalization WHERE session_id=` + f.bind(1) + ` AND run_id=` + f.bind(2)
	if f.Postgres {
		query += ` FOR UPDATE`
	}
	var currentPayload, currentResult string
	err = tx.QueryRowContext(ctx, query, sid, runID).Scan(&currentPayload, &currentResult)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	// Another process may have advanced or completed this job while SQL was free.
	if currentPayload != savedPayload || currentResult != savedResult {
		return nil
	}
	if err = f.ApplyTx(ctx, tx, job, output); err != nil {
		return err
	}
	if nextPayload != nil {
		_, err = tx.ExecContext(ctx, `UPDATE session_pending_finalization SET payload=`+f.bind(1)+`,result='' WHERE session_id=`+f.bind(2)+` AND run_id=`+f.bind(3), string(nextPayload), sid, runID)
		if err != nil {
			return err
		}
	} else {
		if _, err = tx.ExecContext(ctx, `DELETE FROM session_pending_finalization WHERE session_id=`+f.bind(1)+` AND run_id=`+f.bind(2), sid, runID); err != nil {
			return err
		}
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	// Notifications may read committed metadata through SQLite's single pool.
	conn.Close()
	if f.AfterCommit != nil {
		return f.AfterCommit(ctx, job, output)
	}
	return nil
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
	return job, output, result != "", err
}

func (f *Finalizer) generateResult(ctx context.Context, job Finalization, payload string, ready bool) error {
	if ready {
		return nil
	}
	attempts, lease, err := f.claimGeneration(ctx, job, payload)
	if err != nil {
		return err
	}
	generationCtx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	var output FinalizationResult
	if found, err := f.loadFinalization(&job); err != nil {
		return errors.Join(err, f.recordGenerationFailure(job, attempts, lease, err))
	} else if found {
		output, err = f.Generate(generationCtx, job)
		if err != nil {
			return errors.Join(err, f.recordGenerationFailure(job, attempts, lease, err))
		}
	}
	data, err := json.Marshal(output)
	if err != nil {
		return err
	}
	_, err = f.DB.ExecContext(ctx, `UPDATE session_pending_finalization SET result=`+f.bind(1)+` WHERE session_id=`+f.bind(2)+` AND run_id=`+f.bind(3)+` AND payload=`+f.bind(4)+` AND result=''`, string(data), job.SessionID, job.RunID, payload)
	return err
}

func (f *Finalizer) loadFinalization(job *Finalization) (bool, error) {
	if job.Version != 2 {
		return true, nil
	}
	history, err := sessions.ReadRootMetadataAt(f.Workspace, job.SessionID)
	if err != nil {
		return false, err
	}
	boundary := sessions.ImportBoundaryLogSeq(history)
	if job.RunEndLogSeq <= boundary {
		return false, nil
	}
	for index, entry := range history.Entries {
		if entry.LogSeq <= boundary {
			continue
		}
		if entry.LogSeq > job.RunEndLogSeq {
			break
		}
		var runID string
		_ = json.Unmarshal(entry.Extra["run_id"], &runID)
		if runID != job.RunID {
			continue
		}
		if entry.Kind == "run_start" {
			job.RunStartLogSeq = entry.LogSeq
			job.RunSpec = entry.Extra["run_spec"]
		}
		if entry.Kind == "run_end" && entry.LogSeq == job.RunEndLogSeq && len(job.RunSpec) != 0 {
			job.RunEnd = entry
			prefix := sessions.HistoryFromEntries(history.Entries[:index+1])
			if prefix.ActiveBranch != job.BranchTip {
				return false, nil
			}
			job.ImportBoundaryLogSeq = sessions.ImportBoundaryLogSeq(prefix)
			job.Entries = finalizationEntries(prefix.ActiveBranchEntries())
			return true, nil
		}
	}
	return false, nil
}

// Drain is a startup/periodic unit driven by the Go service after activation.
// Give each session one job per round, so a long history cannot monopolize the
// queue. Bound the whole sweep: new jobs are picked up even if a model hangs.
func (f *Finalizer) Drain(ctx context.Context) error {
	// The periodic and manual entry points share one sweep and its four slots.
	if !f.drainMu.TryLock() {
		return nil
	}
	defer f.drainMu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	// A memory retry row can only be created after entering the final phase,
	// so its deadline can be checked without touching the payload. For older
	// rows with only a default retry, the payload distinguishes a default
	// job from a memory job that has never been claimed.
	// A saved result is always eligible for applying effects.
	task := `CASE WHEN json_valid(p.payload) THEN json_extract(p.payload,'$.task') END`
	if f.Postgres {
		task = `CASE WHEN p.payload IS JSON OBJECT THEN p.payload::json->>'task' END`
	}
	rows, err := f.DB.QueryContext(ctx, `SELECT p.session_id,p.run_id
		FROM session_pending_finalization p
		WHERE p.result<>'' OR NOT EXISTS (
			SELECT 1 FROM session_finalization_retry r
			WHERE r.session_id=p.session_id AND r.run_id=p.run_id
				AND CASE
					WHEN r.next_attempt_at<=`+f.bind(1)+` THEN FALSE
					WHEN r.task='memory' THEN TRUE
					WHEN EXISTS (
						SELECT 1 FROM session_finalization_retry m
						WHERE m.session_id=p.session_id AND m.run_id=p.run_id AND m.task='memory'
					) THEN FALSE
					ELSE r.task=COALESCE(`+task+`,'')
				END
		)
		ORDER BY p.session_id,p.run_id`, f.now().UnixMilli())
	if err != nil {
		return err
	}
	var sessions [][][2]string
	for rows.Next() {
		var job [2]string
		if err = rows.Scan(&job[0], &job[1]); err != nil {
			rows.Close()
			return err
		}
		if len(sessions) == 0 || sessions[len(sessions)-1][0][0] != job[0] {
			sessions = append(sessions, nil)
		}
		sessions[len(sessions)-1] = append(sessions[len(sessions)-1], job)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	last := f.lastSession
	for i, jobs := range sessions {
		if jobs[0][0] > last {
			sessions = append(sessions[i:], sessions[:i]...)
			break
		}
	}
	var failures []error
	var mu sync.Mutex
	slots := make(chan struct{}, 4)
	for round := 0; ctx.Err() == nil; round++ {
		var work errgroup.Group
		any := false
	jobsLoop:
		for _, jobs := range sessions {
			if round >= len(jobs) {
				continue
			}
			any = true
			job := jobs[round]
			if ctx.Err() != nil {
				break
			}
			select {
			case slots <- struct{}{}:
			case <-ctx.Done():
				break jobsLoop
			}
			f.lastSession = job[0]
			work.Go(func() error {
				defer func() { <-slots }()
				if ctx.Err() != nil {
					return nil
				}
				if err := f.Process(ctx, job[0], job[1]); err != nil && !errors.Is(err, ErrFinalizationDeferred) {
					mu.Lock()
					failures = append(failures, fmt.Errorf("finalize %s/%s: %w", job[0], job[1], err))
					mu.Unlock()
				}
				return nil
			})
		}
		_ = work.Wait()
		if !any {
			break
		}
	}
	return errors.Join(append(failures, ctx.Err())...)
}
