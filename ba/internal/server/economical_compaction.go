package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"slices"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

// Called after configuration commits while its existing Go writer is still
// held. One ordinary maintenance request bridges configuration to the runner;
// its durable run identity/recovery input replace any idle timer or second queue.
func scheduleEconomicalCompaction(ctx context.Context, writes runner.HistoryWrites, db *sql.DB, postgres bool, sid string, raw json.RawMessage, writer *sessions.Writer) error {
	var configuration struct {
		Version    string `json:"version"`
		Preference string `json:"compaction_preference"`
	}
	if err := json.Unmarshal(raw, &configuration); err != nil {
		return err
	}
	if configuration.Preference != "economical" {
		return nil
	}
	var owner, preference string
	var replay sql.NullString
	if err := db.QueryRowContext(ctx, "SELECT user_id,compaction_preference,replay_state FROM sessions WHERE id="+sqlBind(postgres, 1), sid).Scan(&owner, &preference, &replay); err != nil {
		return err
	}
	if preference != "economical" || retainedBinding(replay) {
		return nil
	}
	history, err := writer.History()
	if err != nil {
		return err
	}
	// A newly created session can receive its application configuration before
	// the first input. Retained preparation cannot summarize an empty branch.
	if !slices.ContainsFunc(history.ActiveBranchEntries(), func(entry sessions.Entry) bool {
		if entry.Kind != "message" {
			return false
		}
		var message struct {
			Role string `json:"role"`
		}
		return json.Unmarshal(entry.Message, &message) == nil && message.Role == "user"
	}) {
		return nil
	}
	if active := sessions.ActiveBusinessRun(history); active != nil && (active.Kind != "run_end" || sessions.BusinessRunStatus(*active) == "waiting_for_input") {
		return nil
	}
	if len(sessions.PendingQuestions(history)) > 0 {
		return nil
	}
	idle, err := (chatqueue.Store{DB: db, Postgres: postgres}).IdleAfterRun(ctx, sid, "", "")
	if err != nil || !idle {
		return err
	}
	// Retries of the same configuration must not create fresh maintenance runs.
	seq := sessions.AdmissionLogSeq(history)
	// Admission rechecks this boundary after release, so a fast runner does
	// not contend with the configuration writer that just prepared its request.
	if err = writer.Close(); err != nil {
		return err
	}
	if err := touchSession(ctx, db, postgres, sid); err != nil {
		return err
	}
	_, err = writes.Queue.SubmitRun(ctx, runner.EconomicalCompactionRequest(sid, owner, "configuration:"+configuration.Version, seq))
	return err
}
