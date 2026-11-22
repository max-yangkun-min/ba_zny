package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
)

type sessionTitleResult struct {
	Title string `json:"title"`
}

type sessionTitleRequest struct {
	Task      string `json:"task"`
	SessionID string `json:"session_id"`
	RunID     string `json:"run_id"`
	Model     string `json:"model"`
	Prompt    string `json:"prompt"`
}

type sessionTitleJob struct {
	sid        string
	candidates map[uint64]bool
}

func withSessionTitles(serviceCtx context.Context, c consumer.Consumer, query RunnerFinalizationQuery, emit func(context.Context, string, string, any) error) consumer.Consumer {
	after := c.AfterConsume
	var inFlight sync.Map
	jobs := make(chan sessionTitleJob, 64)
	for range 4 {
		go func() {
			for {
				select {
				case <-serviceCtx.Done():
					return
				case job := <-jobs:
					titleCtx, cancel := context.WithTimeout(serviceCtx, 20*time.Second)
					if err := generateSessionTitle(titleCtx, c, query, emit, job.sid, job.candidates, &inFlight); err != nil {
						log.Printf("session title generation failed for %q: %T", job.sid, err)
					}
					cancel()
				}
			}
		}()
	}
	c.AfterConsume = func(ctx context.Context, sid string, entries []sessions.Entry) error {
		candidates := make(map[uint64]bool)
		for _, entry := range entries {
			if _, prompt := titleInput(entry); prompt != "" {
				candidates[entry.LogSeq] = true
			}
		}
		if len(candidates) > 0 && serviceCtx.Err() == nil {
			select {
			case jobs <- sessionTitleJob{sid: sid, candidates: candidates}:
			default:
				log.Printf("session title queue full, dropping %q", sid)
			}
		}
		if after != nil {
			return after(ctx, sid, entries)
		}
		return nil
	}
	return c
}

func titleInput(entry sessions.Entry) (runID, prompt string) {
	if entry.Kind != "message" || (entry.LoopName != "" && entry.LoopName != "root") ||
		len(entry.Extra["input_source"]) != 0 {
		return "", ""
	}
	if kind := string(entry.Extra["input_kind"]); kind != "" && kind != `"user"` && kind != `""` {
		return "", ""
	}
	_ = json.Unmarshal(entry.Extra["input_run_id"], &runID)
	var message struct {
		Role    string
		Content json.RawMessage
	}
	if runID == "" || json.Unmarshal(entry.Message, &message) != nil || message.Role != "user" ||
		sessions.IsInternalExchangeInput(message.Content) {
		return "", ""
	}
	return runID, sessions.ExchangePromptText(message.Content)
}

func firstSessionTitleInput(history sessions.History, candidates map[uint64]bool) sessionTitleRequest {
	if sessions.ImportBoundaryLogSeq(history) != 0 {
		return sessionTitleRequest{}
	}
	models := make(map[string]string)
	var input sessionTitleRequest
	for _, entry := range history.Entries {
		switch entry.Kind {
		case "post_chat_followup":
			var data struct {
				AutoTitleGenerated bool `json:"auto_title_generated"`
			}
			if json.Unmarshal(entry.Extra["data"], &data) == nil && data.AutoTitleGenerated {
				return sessionTitleRequest{}
			}
		case "run_start":
			var spec struct {
				Model       string `json:"model"`
				StartReason string `json:"start_reason"`
				Headless    bool   `json:"headless"`
				Subagent    bool   `json:"subagent"`
			}
			var runID string
			_ = json.Unmarshal(entry.Extra["run_id"], &runID)
			if json.Unmarshal(entry.Extra["run_spec"], &spec) == nil && spec.StartReason == "user" && !spec.Headless && !spec.Subagent {
				models[runID] = spec.Model
			}
		case "message":
			if input.RunID != "" {
				continue
			}
			runID, prompt := titleInput(entry)
			if model := models[runID]; model != "" && prompt != "" {
				if !candidates[entry.LogSeq] {
					return sessionTitleRequest{}
				}
				input = sessionTitleRequest{Task: "session_title", RunID: runID, Model: model, Prompt: prompt}
			}
		}
	}
	return input
}

func generateSessionTitle(ctx context.Context, c consumer.Consumer, query RunnerFinalizationQuery, emit func(context.Context, string, string, any) error, sid string, candidates map[uint64]bool, inFlight *sync.Map) error {
	b := func(n int) string { return sqlBind(c.Postgres, n) }
	const emptyTitle = "(intent='' OR intent IS NULL)"
	const rootSession = "(parent_session_id='' OR parent_session_id IS NULL)"
	var replay sql.NullString
	err := c.DB.QueryRowContext(ctx, "SELECT replay_state FROM sessions WHERE id="+b(1)+" AND "+emptyTitle+" AND "+rootSession, sid).Scan(&replay)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	var state sessions.ReplayState
	_ = json.Unmarshal([]byte(replay.String), &state)
	if state.Status == "replay" || state.SourceSessionID != "" || state.Imported {
		return nil
	}
	history, err := sessions.ReadRootMetadataAt(c.Workspace, sid)
	if err != nil {
		return err
	}
	input := firstSessionTitleInput(history, candidates)
	if input.RunID == "" {
		return nil
	}
	if _, exists := inFlight.LoadOrStore(sid, struct{}{}); exists {
		return nil
	}
	defer inFlight.Delete(sid)
	input.SessionID = sid
	// Bound the payload before encoding, even if the first message is very large.
	index := 0
	for offset := range input.Prompt {
		if index == 4000 {
			input.Prompt = input.Prompt[:offset]
			break
		}
		index++
	}
	var output sessionTitleResult
	if err := query.GenerateFinalization(ctx, input, &output); err != nil {
		return err
	}
	if output.Title == "" {
		return nil
	}
	result, err := c.DB.ExecContext(ctx, "UPDATE sessions SET intent="+b(1)+" WHERE id="+b(2)+" AND "+emptyTitle, output.Title, sid)
	if err != nil {
		return err
	}
	if affected, err := result.RowsAffected(); err != nil || affected != 1 {
		return err
	}
	return notifySessionMetadata(ctx, c, emit, sid, nil)
}
