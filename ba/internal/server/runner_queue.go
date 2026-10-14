package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
)

// WithRunnerQueueSettlement commits delivery receipts before the same run's
// terminal release. The existing queue tables remain the only business state.
func WithRunnerQueueSettlement(c consumer.Consumer, broadcast ...func(context.Context, string, string, any) error) consumer.Consumer {
	after := c.AfterConsume
	c.AfterConsume = func(ctx context.Context, sid string, entries []sessions.Entry) error {
		if after != nil {
			if err := after(ctx, sid, entries); err != nil {
				return err
			}
		}
		if err := cleanupTerminalQueueContexts(c.Workspace, sid); err != nil {
			return err
		}
		if len(broadcast) > 0 {
			for _, entry := range entries {
				if entry.Kind != "run_rejected" {
					continue
				}
				var request, command, run, origin string
				var headless bool
				_ = json.Unmarshal(entry.Extra["client_request_id"], &request)
				_ = json.Unmarshal(entry.Extra["command_id"], &command)
				_ = json.Unmarshal(entry.Extra["run_id"], &run)
				_ = json.Unmarshal(entry.Extra["origin_socket_id"], &origin)
				_ = json.Unmarshal(entry.Extra["headless"], &headless)
				// Prepared queue inputs settle through their own durable
				// receipt. Legacy raw sends still need their request-scoped
				// error notification when no Python observer remains.
				if request != "" && origin != "" && command == "" && !headless {
					if err := broadcast[0](ctx, "system:error", origin, map[string]any{"session_id": sid, "chat_run_id": run, "client_request_id": request, "message": "会话状态已变化，消息未能开始，请重试"}); err != nil {
						return err
					}
				}
			}
		}
		changed := false
		for _, entry := range entries {
			if entry.Kind == "run_end" {
				changed = true
				break
			}
			if entry.Kind == "message" && len(entry.Extra["command_id"]) > 0 {
				changed = true
				break
			}
		}
		if len(broadcast) > 0 && changed {
			snapshot, err := (chatqueue.Store{DB: c.DB, Postgres: c.Postgres}).Snapshot(ctx, sid)
			if err != nil {
				return err
			}
			if snapshot.Revision > 0 {
				return broadcast[0](ctx, "chat:queue:updated", sid, snapshot)
			}
		}
		return nil
	}
	apply := c.ApplyTx
	c.ApplyTx = func(ctx context.Context, tx *sql.Tx, sid string, entry sessions.Entry, readMetadata func() (sessions.History, error)) error {
		if apply != nil {
			if err := apply(ctx, tx, sid, entry, readMetadata); err != nil {
				return err
			}
		}
		var commandID, runID string
		_ = json.Unmarshal(entry.Extra["command_id"], &commandID)
		_ = json.Unmarshal(entry.Extra["run_id"], &runID)
		terminal := entry.Kind == "run_end" && sessions.BusinessRunStatus(entry) != ""
		receipt := entry.Kind == "message" && commandID != ""
		if !receipt && !terminal {
			return nil
		}
		b := func(n int) string { return sqlBind(c.Postgres, n) }
		query := "SELECT session_id FROM session_message_queues WHERE session_id=" + b(1)
		if c.Postgres {
			query += " FOR UPDATE"
		}
		var queueID string
		err := tx.QueryRowContext(ctx, query, sid).Scan(&queueID)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		now := time.Now().UTC().Format(time.RFC3339Nano)
		var changed int64
		if receipt {
			result, err := tx.ExecContext(ctx, "UPDATE queued_chat_messages SET status='consumed',version=version+1,updated_at="+b(1)+" WHERE id="+b(2)+" AND session_id="+b(3)+" AND status IN ('delivering','pending','claimed')", now, commandID, sid)
			if err != nil {
				return err
			}
			changed, _ = result.RowsAffected()
		}
		if terminal {
			result, err := tx.ExecContext(ctx, "UPDATE queued_chat_messages SET status='pending',target_run_id=NULL,execution_id=NULL,version=version+1,updated_at="+b(1)+" WHERE session_id="+b(2)+" AND status='delivering' AND (target_run_id="+b(3)+" OR target_run_id IS NULL)", now, sid, runID)
			if err != nil {
				return err
			}
			changed, _ = result.RowsAffected()
			status := sessions.BusinessRunStatus(entry)
			if status == "interrupted" || status == "failed" {
				reason := "run_failed"
				if status == "interrupted" {
					reason = "user_stop"
				}
				_, err = tx.ExecContext(ctx, "UPDATE session_message_queues SET paused="+b(1)+",pause_reason="+b(2)+",revision=revision+1,updated_at="+b(3)+" WHERE session_id="+b(4)+" AND EXISTS (SELECT 1 FROM queued_chat_messages WHERE session_id="+b(5)+" AND status IN ('pending','delivering','claimed'))", true, reason, now, sid, sid)
				return err
			}
		}
		if changed > 0 {
			_, err = tx.ExecContext(ctx, "UPDATE session_message_queues SET revision=revision+1,updated_at="+b(1)+" WHERE session_id="+b(2), now, sid)
		}
		return err
	}
	return c
}
