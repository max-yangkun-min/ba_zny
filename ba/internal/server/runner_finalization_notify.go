package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
)

// Metadata is read after the CAS commit, so a manual title wins over a generated
// suggestion. Reconnecting clients recover the same values from session detail.
func runnerFinalizationNotifier(c consumer.Consumer, emit func(context.Context, string, string, any) error) func(context.Context, consumer.Finalization, consumer.FinalizationResult) error {
	return func(ctx context.Context, job consumer.Finalization, out consumer.FinalizationResult) error {
		var data finalizationData
		if len(out.Data) == 0 {
			return nil
		}
		if err := json.Unmarshal(out.Data, &data); err != nil {
			return err
		}
		if data.ProjectTitle == "" {
			return nil
		}
		return notifySessionMetadata(ctx, c, emit, job.SessionID, data.ProjectID)
	}
}

func notifySessionMetadata(ctx context.Context, c consumer.Consumer, emit func(context.Context, string, string, any) error, sid string, projectID *int64) error {
	var title string
	var shared bool
	if err := c.DB.QueryRowContext(ctx, `SELECT COALESCE(intent,''),shared FROM sessions WHERE id=`+sqlBind(c.Postgres, 1), sid).Scan(&title, &shared); errors.Is(err, sql.ErrNoRows) {
		return nil
	} else if err != nil {
		return err
	}
	payload := map[string]any{"session_id": sid, "intent": title}
	if projectID != nil {
		var name string
		err := c.DB.QueryRowContext(ctx, `SELECT name FROM agent_board_project WHERE id=`+sqlBind(c.Postgres, 1), *projectID).Scan(&name)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if name != "" {
			payload["project_id"] = *projectID
			payload["project_name"] = name
		}
	}
	rooms := []string{sid, sid + ":status"}
	if shared {
		rooms = append(rooms, sid+":shared")
	}
	var failures []error
	for _, room := range rooms {
		if err := emit(ctx, "session:updated", room, payload); err != nil {
			failures = append(failures, err)
		}
	}
	return errors.Join(failures...)
}
