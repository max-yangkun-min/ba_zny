package server

import (
	"context"
	"encoding/json"
	"errors"
	"os"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
)

// Startup repairs only unowned replay work. A surviving playback or runner
// keeps the existing sidecar lock, and an ordinary run_start remains its own
// authority even if the SQL replay metadata has not yet been cleared.
func interruptIdleReplays(ctx context.Context, c consumer.Consumer) error {
	rows, err := c.DB.QueryContext(ctx, `SELECT id,replay_state FROM sessions WHERE status='running' AND replay_state IS NOT NULL`)
	if err != nil {
		return err
	}
	type item struct{ sid, replay string }
	var candidates []item
	for rows.Next() {
		var value item
		if err = rows.Scan(&value.sid, &value.replay); err != nil {
			rows.Close()
			return err
		}
		candidates = append(candidates, value)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	for _, value := range candidates {
		var replay struct {
			SourceSessionID string `json:"source_session_id"`
		}
		if json.Unmarshal([]byte(value.replay), &replay) != nil || replay.SourceSessionID == "" {
			continue
		}
		guard, err := sessions.TryHistoryGuard(c.Workspace, value.sid)
		if errors.Is(err, sessions.ErrHistoryBusy) || errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		history, err := sessions.ReadRootMetadataAt(c.Workspace, value.sid)
		if err == nil {
			control := sessions.ActiveBusinessRun(history)
			if control == nil || sessions.BusinessRunStatus(*control) != "running" {
				_, err = c.DB.ExecContext(ctx, `UPDATE sessions SET status='interrupted' WHERE id=`+sqlBind(c.Postgres, 1)+` AND status='running' AND replay_state=`+sqlBind(c.Postgres, 2), value.sid, value.replay)
			}
		}
		closeErr := guard.Close()
		if err != nil {
			return err
		}
		if closeErr != nil {
			return closeErr
		}
	}
	return nil
}
