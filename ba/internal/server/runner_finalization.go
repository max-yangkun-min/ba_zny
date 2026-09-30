package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

// NewRunnerConsumer provides the server's concrete derived-state transaction.
// History projections are read from logs; only the rebuildable search cache is
// persisted in SQL. Nothing calls this constructor from production yet.
func NewRunnerConsumer(db *sql.DB, workspace string, postgres bool) consumer.Consumer {
	c := consumer.Consumer{DB: db, Workspace: workspace, Postgres: postgres}
	c.ApplyTx = func(ctx context.Context, tx *sql.Tx, sid string, entry sessions.Entry) error {
		if entry.Kind == "run_start" && sessions.BusinessRunStatus(entry) != "" {
			// Match SessionIndex.update_status: a new business run invalidates
			// the prior answer even if its own followup later fails or is empty.
			_, err := tx.ExecContext(ctx, `UPDATE sessions SET feedback_eligible_entry_id=NULL WHERE id=`+sqlBind(postgres, 1), sid)
			return err
		}
		if entry.Kind != "rewind_marker" && entry.Kind != "run_end" {
			return nil
		}
		history, err := sessions.ReadRootMetadataAt(workspace, sid)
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
		if control := sessions.ActiveBusinessRun(sessions.HistoryFromEntries(prefix)); control != nil {
			status = sessions.BusinessRunStatus(*control)
		}
		// Only correct the physical tail when it belongs to an abandoned branch.
		_, err = tx.ExecContext(ctx, `UPDATE sessions SET status=`+sqlBind(postgres, 1)+`,feedback_eligible_entry_id=NULL WHERE id=`+sqlBind(postgres, 2)+` AND status<>`+sqlBind(postgres, 3), status, sid, status)
		return err
	}
	c.RebuildTx = func(ctx context.Context, tx *sql.Tx, sid string, h sessions.History) error {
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
	LegacyID       *int64  `json:"legacy_id"`
}

type finalizationData struct {
	Title            string            `json:"title"`
	ProjectID        string            `json:"project_id"`
	ProjectTitle     string            `json:"project_title"`
	UserID           string            `json:"user_entry_id"`
	AssistantID      string            `json:"assistant_entry_id"`
	FeedbackEligible bool              `json:"feedback_eligible"`
	MemoryOperations []memoryOperation `json:"memory_operations"`
}

// NewRunnerFinalizer wires computed output to CAS titles, feedback, canonical
// memory rows and R2 history writes. Generate is the Python business query;
// it must use generate_finalization and return computed output only.
func NewRunnerFinalizer(c consumer.Consumer, writes runner.HistoryWrites, generate func(context.Context, consumer.Finalization) (consumer.FinalizationResult, error)) consumer.Finalizer {
	f := consumer.Finalizer{Consumer: c, Writes: writes}
	f.Generate = func(ctx context.Context, job consumer.Finalization) (consumer.FinalizationResult, error) {
		current, _, _, err := finalizationSource(c, job)
		if err != nil {
			return consumer.FinalizationResult{}, err
		}
		if !current {
			return consumer.FinalizationResult{}, nil
		}
		if job.Task == "memory" {
			history, err := sessions.ReadRootMetadataAt(c.Workspace, job.SessionID)
			if err != nil {
				return consumer.FinalizationResult{}, err
			}
			latest := sessions.ActiveBusinessRun(history)
			if latest != nil {
				var rid string
				_ = json.Unmarshal(latest.Extra["run_id"], &rid)
				if rid != job.RunID {
					return consumer.FinalizationResult{}, nil
				}
				if latest.Kind == "run_start" {
					return consumer.FinalizationResult{}, ErrMemoryNotReady
				}
			}
			guard, err := sessions.TryHistoryGuard(c.Workspace, job.SessionID)
			if errors.Is(err, sessions.ErrHistoryBusy) {
				return consumer.FinalizationResult{}, ErrMemoryNotReady
			}
			if err != nil {
				return consumer.FinalizationResult{}, err
			}
			guard.Close()
			pending, err := runner.HasPendingBackground(c.Workspace, job.SessionID)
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
		current, latestUser, latestAssistant, err := finalizationSource(c, job)
		if err != nil {
			return out, err
		}
		if !current {
			return consumer.FinalizationResult{}, nil
		}
		var data finalizationData
		if len(out.Data) == 0 {
			return out, nil
		}
		if err = json.Unmarshal(out.Data, &data); err != nil {
			return out, err
		}
		if data.AssistantID != "" && (latestUser != data.UserID || latestAssistant != data.AssistantID) {
			// Keep the original source's title/memory; old suggestions and feedback
			// must not become the next exchange's results.
			out.Records = nil
			data.AssistantID = ""
			out.Data, err = json.Marshal(data)
		}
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
		current, latestUser, latestAssistant, err := finalizationSource(c, job)
		if err != nil {
			return err
		}
		if !current {
			return nil
		}
		if data.Title != "" {
			if _, err := tx.ExecContext(ctx, `UPDATE sessions SET intent=`+b(1)+` WHERE id=`+b(2)+` AND (intent='' OR intent IS NULL)`, data.Title, job.SessionID); err != nil {
				return err
			}
		}
		if data.ProjectID != "" && data.ProjectTitle != "" {
			if _, err := tx.ExecContext(ctx, `UPDATE agent_board_project SET name=`+b(1)+` WHERE id=`+b(2)+` AND name=''`, data.ProjectTitle, data.ProjectID); err != nil {
				return err
			}
		}
		if data.AssistantID != "" && latestUser == data.UserID && latestAssistant == data.AssistantID {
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
			if op.LegacyID != nil { // Existing fallback extraction merges content in place.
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
			var id int64
			err = tx.QueryRowContext(ctx, `INSERT INTO memories(type,content,source_session,user_id,skill_name,created_at,updated_at,record_type,scope,owner,topic,write_reason) VALUES(`+b(1)+`,`+b(2)+`,`+b(3)+`,`+b(4)+`,`+b(5)+`,`+b(6)+`,`+b(7)+`,`+b(8)+`,`+b(9)+`,`+b(10)+`,`+b(11)+`,`+b(12)+`) RETURNING id`, op.Type, op.Content, job.SessionID, op.UserID, op.SkillName, now, now, recordType, op.Scope, op.Owner, op.Topic, op.Reason).Scan(&id)
			if err != nil {
				return err
			}
			temporaryIDs[-int64(index+1)] = id
			if op.Action == "replace" && op.TargetMemoryID != nil {
				if _, err = tx.ExecContext(ctx, `UPDATE memories SET disabled=`+b(1)+`,superseded_by=`+b(2)+`,updated_at=`+b(3)+` WHERE id=`+b(4)+` AND scope=`+b(5)+` AND owner=`+b(6), true, id, now, *op.TargetMemoryID, op.Scope, op.Owner); err != nil {
					return err
				}
			}
			// External vector effects have their own durable progress. S1 must drain
			// this queue through the existing memory service, keyed by canonical ID.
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

func finalizationSource(c consumer.Consumer, job consumer.Finalization) (bool, string, string, error) {
	h, err := sessions.ReadRootMetadataAt(c.Workspace, job.SessionID)
	if err != nil {
		return false, "", "", err
	}
	active := h.ActiveBranchEntries()
	current := job.BranchTip == "" && h.ActiveBranch == ""
	latestUser, latestAssistant := "", ""
	for _, e := range active {
		if e.ID == job.BranchTip {
			current = true
		}
		if e.Kind == "message" && (e.LoopName == "" || e.LoopName == "root") {
			var msg struct {
				Role    string
				Content json.RawMessage
			}
			_ = json.Unmarshal(e.Message, &msg)
			if msg.Role == "user" && !internalFinalizationInput(msg.Content) {
				latestUser, latestAssistant = e.ID, ""
			} else if msg.Role == "assistant" {
				latestAssistant = e.ID
			}
		}
	}
	return current, latestUser, latestAssistant, nil
}

// Keep the exchange boundary aligned with Python _latest_root_exchange_ids:
// background/system inputs do not replace a user's exchange.
func internalFinalizationInput(content json.RawMessage) bool {
	var text string
	if json.Unmarshal(content, &text) != nil {
		var parts []struct{ Type, Text string }
		if json.Unmarshal(content, &parts) != nil {
			return false
		}
		var texts []string
		for _, part := range parts {
			if part.Type == "text" && strings.TrimSpace(part.Text) != "" {
				texts = append(texts, strings.TrimSpace(part.Text))
			}
		}
		text = strings.Join(texts, "\n")
	}
	text = strings.ToLower(strings.TrimSpace(text))
	for _, tag := range []string{"system-reminder", "system-notification"} {
		if strings.HasPrefix(text, "<"+tag+">") && strings.HasSuffix(text, "</"+tag+">") {
			return true
		}
	}
	return false
}

// RunnerFinalizationQuery is satisfied by serverapi.Client. S1 supplies the
// existing service-authenticated query client; no public handler is exposed.
type RunnerFinalizationQuery interface {
	GenerateFinalization(context.Context, any, any) error
}

func NewRunnerFinalizerWithQuery(c consumer.Consumer, writes runner.HistoryWrites, query RunnerFinalizationQuery) consumer.Finalizer {
	return NewRunnerFinalizer(c, writes, func(ctx context.Context, job consumer.Finalization) (consumer.FinalizationResult, error) {
		var result consumer.FinalizationResult
		err := query.GenerateFinalization(ctx, job, &result)
		var status *serverapi.StatusError
		if errors.As(err, &status) && status.Code == 409 {
			return result, ErrMemoryNotReady
		}
		return result, err
	})
}
