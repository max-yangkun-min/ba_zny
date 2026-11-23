package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
	"github.com/blade-hq/blade-agent/ba/internal/runner/plan"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

// NewRunnerConsumer provides the server's concrete derived-state transaction.
// History projections are read from logs; only the rebuildable search cache is
// persisted in SQL. The internal runner service installs this transaction.
func NewRunnerConsumer(db *sql.DB, workspace string, postgres bool) consumer.Consumer {
	c := consumer.Consumer{DB: db, Workspace: workspace, Postgres: postgres}
	c.ApplyBatchTx = func(ctx context.Context, tx *sql.Tx, _ string, entries []sessions.Entry) error {
		hits := map[int64]int{}
		for _, entry := range entries {
			if entry.Kind != "step_start" {
				continue
			}
			var ids []int64
			if raw := entry.Extra["memory_hit_ids"]; len(raw) > 0 {
				if err := json.Unmarshal(raw, &ids); err != nil {
					return err
				}
			}
			seen := map[int64]bool{}
			for _, id := range ids {
				if id > 0 && !seen[id] {
					hits[id]++
					seen[id] = true
				}
			}
		}
		ids := make([]int64, 0, len(hits))
		for id := range hits {
			ids = append(ids, id)
		}
		slices.Sort(ids)
		now := time.Now().UTC().Format(time.RFC3339Nano)
		for _, id := range ids {
			if _, err := tx.ExecContext(ctx, `UPDATE memories SET hit_count=hit_count+`+sqlBind(postgres, 1)+`,last_hit_at=`+sqlBind(postgres, 2)+` WHERE id=`+sqlBind(postgres, 3), hits[id], now, id); err != nil {
				return err
			}
		}
		return nil
	}
	c.ApplyTx = func(ctx context.Context, tx *sql.Tx, sid string, entry sessions.Entry, readMetadata func() (sessions.History, error)) error {
		if entry.Kind == "planning_summary" {
			entries := []sessions.Entry{entry}
			if err := sessions.MaterializeRootEntriesAt(workspace, sid, entries); err != nil {
				return err
			}
			entry = entries[0]
			var message struct {
				Content string `json:"content"`
			}
			if err := json.Unmarshal(entry.Message, &message); err != nil {
				return err
			}
			summary := strings.TrimSpace(message.Content)
			summary = strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(summary, "<planning-summary>"), "</planning-summary>"))
			_, err := tx.ExecContext(ctx, `UPDATE sessions SET plan_summary=`+sqlBind(postgres, 1)+` WHERE id=`+sqlBind(postgres, 2), summary, sid)
			return err
		}
		if entry.Kind == "run_start" && sessions.BusinessRunStatus(entry) != "" {
			var spec struct {
				Headless bool `json:"headless"`
			}
			if raw := entry.Extra["run_spec"]; len(raw) > 0 {
				if err := json.Unmarshal(raw, &spec); err != nil {
					return err
				}
			}
			initiator := "ui"
			if spec.Headless {
				initiator = "sdk"
			}
			_, err := tx.ExecContext(ctx, `UPDATE sessions SET feedback_eligible_entry_id=NULL,initiator=COALESCE(initiator,`+sqlBind(postgres, 1)+`) WHERE id=`+sqlBind(postgres, 2), initiator, sid)
			return err
		}
		if entry.Kind == "plan_update" {
			doc := plan.ActivePlanFromRecords([]sessions.Entry{entry})
			if doc != nil && (doc.Revision == 1 || doc.Phase == plan.Completed || len(entry.Extra["approved_request_id"]) > 0) {
				return writePlanSummary(ctx, tx, postgres, sid, doc)
			}
			return nil
		}
		if entry.Kind != "rewind_marker" && entry.Kind != "run_end" {
			return nil
		}
		history, err := readMetadata()
		if err != nil {
			return err
		}
		var prefix []sessions.Entry
		for _, e := range history.Entries {
			if e.LogSeq > entry.LogSeq {
				break
			}
			prefix = append(prefix, e)
		}
		status := "created"
		view := sessions.HistoryFromEntries(prefix)
		if err := projectPlanSummary(ctx, tx, postgres, sid, view); err != nil {
			return err
		}
		if control := sessions.ActiveBusinessRun(view); control != nil {
			status = sessions.BusinessRunStatus(*control)
		}
		_, err = tx.ExecContext(ctx, `UPDATE sessions SET status=`+sqlBind(postgres, 1)+`,feedback_eligible_entry_id=NULL WHERE id=`+sqlBind(postgres, 2)+` AND (status<>`+sqlBind(postgres, 3)+` OR `+sqlBind(postgres, 4)+`='rewind_marker')`, status, sid, status, entry.Kind)
		return err
	}
	c.RebuildTx = func(ctx context.Context, tx *sql.Tx, sid string, h sessions.History) error {
		if err := projectPlanSummary(ctx, tx, postgres, sid, h); err != nil {
			return err
		}
		status := "created"
		if control := sessions.ActiveBusinessRun(h); control != nil {
			status = sessions.BusinessRunStatus(*control)
		}
		_, err := tx.ExecContext(ctx, `UPDATE sessions SET status=`+sqlBind(postgres, 1)+`,feedback_eligible_entry_id=NULL WHERE id=`+sqlBind(postgres, 2), status, sid)
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `DELETE FROM session_search_documents WHERE session_id=`+sqlBind(postgres, 1), sid)
		return err
	}
	return c
}

func writePlanSummary(ctx context.Context, tx *sql.Tx, postgres bool, sid string, doc *plan.PlanDocument) error {
	var summary any
	if doc != nil {
		summary = plan.BuildPlanSummary(doc)
	}
	_, err := tx.ExecContext(ctx, `UPDATE sessions SET plan_summary=`+sqlBind(postgres, 1)+` WHERE id=`+sqlBind(postgres, 2), summary, sid)
	return err
}

func projectPlanSummary(ctx context.Context, tx *sql.Tx, postgres bool, sid string, history sessions.History) error {
	if !slices.ContainsFunc(history.Entries, func(entry sessions.Entry) bool {
		return entry.Kind == "plan_update" && (entry.LoopName == "" || entry.LoopName == "root") || entry.Kind == "truncate" && string(entry.Extra["truncated_plan"]) == "true"
	}) {
		return nil
	}
	return writePlanSummary(ctx, tx, postgres, sid, plan.ActivePlanFromRecords(history.ActiveBranchEntries()))
}

func sqlBind(pg bool, n int) string {
	if pg {
		return fmt.Sprintf("$%d", n)
	}
	return "?"
}

var ErrMemoryNotReady = consumer.ErrFinalizationDeferred

type memoryOperation struct {
	Action         string  `json:"action"`
	Type           string  `json:"type"`
	Content        string  `json:"content"`
	SourceSession  string  `json:"source_session"`
	UserID         *string `json:"user_id"`
	Scope          string  `json:"scope"`
	Owner          string  `json:"owner"`
	SkillName      *string `json:"skill_name"`
	Topic          *string `json:"topic"`
	Reason         *string `json:"write_reason"`
	TargetMemoryID *int64  `json:"target_memory_id"`
	TargetMem0ID   *string `json:"target_mem0_id,omitempty"`
	LegacyID       *int64  `json:"legacy_id"`
}

type finalizationData struct {
	ProjectID        *int64            `json:"project_id"`
	ProjectTitle     string            `json:"project_title"`
	UserID           string            `json:"user_entry_id"`
	AssistantID      string            `json:"assistant_entry_id"`
	FeedbackEligible bool              `json:"feedback_eligible"`
	MemoryOperations []memoryOperation `json:"memory_operations"`
}

// NewRunnerFinalizer wires computed output to conditional project naming, feedback, canonical
// memory rows and R2 history writes. Generate is the Python business query;
// it must use generate_finalization and return computed output only.
func NewRunnerFinalizer(c consumer.Consumer, writes runner.HistoryWrites, generate func(context.Context, consumer.Finalization) (consumer.FinalizationResult, error)) *consumer.Finalizer {
	return newRunnerFinalizer(c, writes, generate, nil)
}

func newRunnerFinalizer(c consumer.Consumer, writes runner.HistoryWrites, generate func(context.Context, consumer.Finalization) (consumer.FinalizationResult, error), commandForTask func(runner.BackgroundTask) runner.BackgroundCommand) *consumer.Finalizer {
	f := &consumer.Finalizer{Consumer: c, Writes: writes}
	f.Generate = func(ctx context.Context, job consumer.Finalization) (consumer.FinalizationResult, error) {
		source, err := finalizationSource(c, job)
		if err != nil {
			return consumer.FinalizationResult{}, err
		}
		if !source.branchCurrent || (job.Task == "memory" && !source.runCurrent) {
			return consumer.FinalizationResult{}, nil
		}
		if job.Task == "memory" {
			history, err := sessions.ReadRootMetadataAt(c.Workspace, job.SessionID)
			if err != nil {
				return consumer.FinalizationResult{}, err
			}
			latest := sessions.ActiveBusinessRun(history)
			if latest != nil && latest.Kind == "run_start" {
				return consumer.FinalizationResult{}, ErrMemoryNotReady
			}
			guard, err := sessions.TryHistoryGuard(c.Workspace, job.SessionID)
			if errors.Is(err, sessions.ErrHistoryBusy) {
				return consumer.FinalizationResult{}, ErrMemoryNotReady
			}
			if err != nil {
				return consumer.FinalizationResult{}, err
			}
			guard.Close()
			pending, err := runner.HasPendingBackground(ctx, c.Workspace, job.SessionID, commandForTask)
			if err != nil {
				return consumer.FinalizationResult{}, err
			}
			if pending {
				return consumer.FinalizationResult{}, ErrMemoryNotReady
			}
		}
		job.Entries = append([]sessions.Entry(nil), job.Entries...)
		if err := sessions.MaterializeRootEntriesAt(c.Workspace, job.SessionID, job.Entries); err != nil {
			return consumer.FinalizationResult{}, err
		}
		return generate(ctx, job)
	}
	f.Filter = func(ctx context.Context, job consumer.Finalization, out consumer.FinalizationResult) (consumer.FinalizationResult, error) {
		source, err := finalizationSource(c, job)
		if err != nil {
			return out, err
		}
		if !source.branchCurrent || (job.Task == "memory" && !source.runCurrent) {
			return consumer.FinalizationResult{}, nil
		}
		var data finalizationData
		if len(out.Data) == 0 {
			return out, nil
		}
		if err = json.Unmarshal(out.Data, &data); err != nil {
			return out, err
		}
		if !source.runCurrent || (data.AssistantID != "" && (source.latestUser != data.UserID || source.latestAssistant != data.AssistantID)) {
			out.Records = nil
			data.AssistantID = ""
			if !source.runCurrent {
				data.MemoryOperations = nil
				out.NextTask = ""
			}
			out.Data, err = json.Marshal(data)
		}
		return out, err
	}
	f.PrepareApply = func(_ context.Context, job consumer.Finalization, out consumer.FinalizationResult) (consumer.FinalizationResult, error) {
		if len(out.Data) == 0 {
			return out, nil
		}
		source, err := finalizationSource(c, job)
		out.ApplyState = source
		return out, err
	}
	f.ApplyTx = func(ctx context.Context, tx *sql.Tx, job consumer.Finalization, out consumer.FinalizationResult) error {
		if len(out.Data) == 0 {
			return nil
		}
		var data finalizationData
		if err := json.Unmarshal(out.Data, &data); err != nil {
			return err
		}
		b := func(n int) string { return sqlBind(c.Postgres, n) }
		now := time.Now().UTC().Format(time.RFC3339Nano)
		source, ok := out.ApplyState.(finalizationSourceState)
		if !ok {
			return errors.New("finalization apply state was not prepared")
		}
		var err error
		if !source.branchCurrent || (job.Task == "memory" && !source.runCurrent) {
			return nil
		}
		if data.ProjectID != nil && data.ProjectTitle != "" {
			if _, err := tx.ExecContext(ctx, `UPDATE agent_board_project SET name=`+b(1)+` WHERE id=`+b(2)+` AND name=''`, data.ProjectTitle, *data.ProjectID); err != nil {
				return err
			}
		}
		if !source.runCurrent {
			return nil
		}
		if data.AssistantID != "" && source.latestUser == data.UserID && source.latestAssistant == data.AssistantID {
			var eligible any
			if data.FeedbackEligible {
				eligible = data.AssistantID
			}
			if _, err = tx.ExecContext(ctx, `UPDATE sessions SET feedback_eligible_entry_id=`+b(1)+` WHERE id=`+b(2), eligible, job.SessionID); err != nil {
				return err
			}
		}
		temporaryIDs := map[int64]int64{}
		for index, op := range data.MemoryOperations {
			if op.TargetMemoryID != nil && *op.TargetMemoryID < 0 {
				id, ok := temporaryIDs[*op.TargetMemoryID]
				if !ok {
					return errors.New("staged memory target does not exist")
				}
				op.TargetMemoryID = &id
			}
			if op.SourceSession != job.SessionID {
				return errors.New("memory source does not match finalization")
			}
			if op.LegacyID != nil {
				if _, err = tx.ExecContext(ctx, `UPDATE memories SET content=`+b(1)+`,updated_at=`+b(2)+` WHERE id=`+b(3), op.Content, now, *op.LegacyID); err != nil {
					return err
				}
				continue
			}
			if op.Action == "legacy_add" && op.Scope == "" {
				op.Scope = "user"
				if op.UserID != nil {
					op.Owner = *op.UserID
				}
			}
			recordType := "memory"
			if op.Action == "skill_comment" {
				recordType = "skill_comment"
				op.Scope = "skill_comment"
				if op.SkillName != nil {
					op.Owner = *op.SkillName
				}
			}
			op.TargetMem0ID = nil
			if op.Action == "replace" && op.TargetMemoryID != nil {
				var old sql.NullString
				err = tx.QueryRowContext(ctx, `SELECT mem0_id FROM memories WHERE id=`+b(1)+` AND scope=`+b(2)+` AND owner=`+b(3), *op.TargetMemoryID, op.Scope, op.Owner).Scan(&old)
				if err != nil && !errors.Is(err, sql.ErrNoRows) {
					return err
				}
				if old.Valid && old.String != "" {
					op.TargetMem0ID = &old.String
				}
			}
			var id int64
			err = tx.QueryRowContext(ctx, `INSERT INTO memories(type,content,source_session,user_id,skill_name,created_at,updated_at,record_type,scope,owner,topic,write_reason) VALUES(`+b(1)+`,`+b(2)+`,`+b(3)+`,`+b(4)+`,`+b(5)+`,`+b(6)+`,`+b(7)+`,`+b(8)+`,`+b(9)+`,`+b(10)+`,`+b(11)+`,`+b(12)+`) RETURNING id`, op.Type, op.Content, job.SessionID, op.UserID, op.SkillName, now, now, recordType, op.Scope, op.Owner, op.Topic, op.Reason).Scan(&id)
			if err != nil {
				return err
			}
			temporaryIDs[-int64(index+1)] = id
			if err = evictFinalizationMemories(ctx, tx, c.Postgres, op.UserID, time.Now().UTC()); err != nil {
				return err
			}
			if op.Action == "replace" && op.TargetMemoryID != nil {
				if _, err = tx.ExecContext(ctx, `UPDATE memories SET disabled=`+b(1)+`,superseded_by=`+b(2)+`,updated_at=`+b(3)+` WHERE id=`+b(4)+` AND scope=`+b(5)+` AND owner=`+b(6), true, id, now, *op.TargetMemoryID, op.Scope, op.Owner); err != nil {
					return err
				}
			}
			if recordType == "memory" && op.Action != "legacy_add" {
				payload, _ := json.Marshal(op)
				if _, err = tx.ExecContext(ctx, `INSERT INTO session_memory_index_pending(memory_id,payload) VALUES(`+b(1)+`,`+b(2)+`) ON CONFLICT(memory_id) DO NOTHING`, id, string(payload)); err != nil {
					return err
				}
			}
		}
		return nil
	}
	return f
}

type finalizationSourceState struct {
	branchCurrent, runCurrent   bool
	latestUser, latestAssistant string
}

func finalizationSource(c consumer.Consumer, job consumer.Finalization) (finalizationSourceState, error) {
	h, err := sessions.ReadRootMetadataAt(c.Workspace, job.SessionID)
	if err != nil {
		return finalizationSourceState{}, err
	}
	latest := sessions.ActiveBusinessRun(h)
	var rid string
	if latest != nil {
		_ = json.Unmarshal(latest.Extra["run_id"], &rid)
	}
	active := h.ActiveBranchEntries()
	current := job.BranchTip == "" && h.ActiveBranch == ""
	latestUser, latestAssistant := sessions.LatestRootExchangeIDs(active)
	for _, e := range active {
		if e.ID == job.BranchTip {
			current = true
		}
	}
	return finalizationSourceState{branchCurrent: current, runCurrent: rid == job.RunID, latestUser: latestUser, latestAssistant: latestAssistant}, nil
}

// RunnerFinalizationQuery is satisfied by serverapi.Client. S1 supplies the
// existing service-authenticated query client; no public handler is exposed.
type RunnerFinalizationQuery interface {
	GenerateFinalization(context.Context, any, any) error
}

func classifyFinalizationStatus(status *serverapi.StatusError) error {
	if status.Code == 409 {
		return ErrMemoryNotReady
	}
	var body struct {
		Detail struct {
			Category  string `json:"category"`
			Retryable bool   `json:"retryable"`
		} `json:"detail"`
	}
	if json.Unmarshal([]byte(status.Body), &body) == nil && body.Detail.Category != "" {
		return &consumer.FinalizationFailure{Category: body.Detail.Category, Retryable: body.Detail.Retryable}
	}
	switch status.Code {
	case 401, 403:
		return &consumer.FinalizationFailure{Category: "authentication", Retryable: false}
	case 400, 404, 422:
		return &consumer.FinalizationFailure{Category: "invalid_request", Retryable: false}
	case 413:
		return &consumer.FinalizationFailure{Category: "context_length_exceeded", Retryable: false}
	case 429:
		return &consumer.FinalizationFailure{Category: "rate_limit", Retryable: true}
	case 504:
		return &consumer.FinalizationFailure{Category: "timeout", Retryable: true}
	case 500, 502, 503:
		return &consumer.FinalizationFailure{Category: "upstream_unavailable", Retryable: true}
	default:
		return status
	}
}

func NewRunnerFinalizerWithQuery(c consumer.Consumer, writes runner.HistoryWrites, query RunnerFinalizationQuery, commandForTask func(runner.BackgroundTask) runner.BackgroundCommand) *consumer.Finalizer {
	return newRunnerFinalizer(c, writes, func(ctx context.Context, job consumer.Finalization) (consumer.FinalizationResult, error) {
		var result consumer.FinalizationResult
		err := query.GenerateFinalization(ctx, job, &result)
		var status *serverapi.StatusError
		if errors.As(err, &status) {
			return result, classifyFinalizationStatus(status)
		}
		return result, err
	}, commandForTask)
}
