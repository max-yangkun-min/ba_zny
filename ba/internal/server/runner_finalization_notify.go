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
		if data.Title == "" && data.ProjectTitle == "" {
			return nil
		}
		var title string
		var shared bool
		if err := c.DB.QueryRowContext(ctx, `SELECT COALESCE(intent,''),shared FROM sessions WHERE id=`+sqlBind(c.Postgres, 1), job.SessionID).Scan(&title, &shared); errors.Is(err, sql.ErrNoRows) {
			return nil
		} else if err != nil {
			return err
		}
		payload := map[string]any{"session_id": job.SessionID, "intent": title}
		if data.ProjectID != nil && data.ProjectTitle != "" {
			var name string
			err := c.DB.QueryRowContext(ctx, `SELECT name FROM agent_board_project WHERE id=`+sqlBind(c.Postgres, 1), *data.ProjectID).Scan(&name)
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			if name != "" {
				payload["project_id"] = *data.ProjectID
				payload["project_name"] = name
			}
		}
		rooms := []string{job.SessionID, job.SessionID + ":status"}
		if shared {
			rooms = append(rooms, job.SessionID+":shared")
		}
		var failures []error
		for _, room := range rooms {
			if err := emit(ctx, "session:updated", room, payload); err != nil {
				failures = append(failures, err)
			}
		}
		return errors.Join(failures...)
	}
}
