package chatqueue

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

const DeletingChild = "deleting"

// EnqueueChildInput uses the normal queue lock to keep acceptance and resume
// on one side of child deletion's pause. The parent is checked at the tool
// entry point; this check prevents a late in-flight request recreating a queue.
func (s Store) EnqueueChildInput(ctx context.Context, sid, request, content string, options json.RawMessage) error {
	message, err := json.Marshal(content)
	if err != nil {
		return err
	}
	return s.write(ctx, sid, func(q queryer) error {
		var exists bool
		if err := q.QueryRowContext(ctx, s.query(`SELECT EXISTS (SELECT 1 FROM sessions WHERE id=?)`), sid).Scan(&exists); err != nil {
			return err
		}
		if !exists {
			return errors.New("子会话已删除")
		}
		var deleting bool
		if err := q.QueryRowContext(ctx, s.query(`SELECT EXISTS (
			SELECT 1 FROM session_message_queues WHERE session_id=? AND paused AND pause_reason=?)`), sid, DeletingChild).Scan(&deleting); err != nil {
			return err
		}
		if deleting {
			return errors.New("子会话正在删除")
		}
		at := now()
		if err := s.insertInput(ctx, q, sid, at, content, &request, message, options, nil, "", InputMeta{InputKind: "system"}); err != nil {
			return err
		}
		_, err := q.ExecContext(ctx, s.query(`UPDATE session_message_queues
			SET paused=FALSE,pause_reason=NULL,revision=revision+1,updated_at=? WHERE session_id=? AND paused`), at, sid)
		return err
	})
}

// ResumeBoardInputTx uses the delivery lock taken by EnqueueInputTx. A
// concurrent workspace cleanup wins before the binding is committed.
func (s Store) ResumeBoardInputTx(ctx context.Context, tx *sql.Tx, sid string) error {
	var reason *string
	if err := tx.QueryRowContext(ctx, s.query("SELECT pause_reason FROM session_message_queues WHERE session_id=?"), sid).Scan(&reason); err != nil {
		return err
	}
	if reason != nil && *reason == DeletingChild {
		return ErrSessionDeleting
	}
	_, err := tx.ExecContext(ctx, s.query("UPDATE session_message_queues SET paused=FALSE,pause_reason=NULL,revision=revision+1,updated_at=? WHERE session_id=? AND paused"), now(), sid)
	return err
}

var ErrSessionDeleting = errors.New("会话工作区正在清理")

func (s Store) FenceWorkspaceCleanup(ctx context.Context, sid string) (State, error) {
	var prior State
	err := s.write(ctx, sid, func(q queryer) error {
		snapshot, err := s.snapshot(ctx, q, sid)
		if err != nil {
			return err
		}
		if snapshot.PauseReason != nil && *snapshot.PauseReason == DeletingChild {
			return ErrSessionDeleting
		}
		prior.Paused, prior.PauseReason = snapshot.Paused, snapshot.PauseReason
		at := now()
		_, err = q.ExecContext(ctx, s.query("INSERT INTO session_message_queues(session_id,revision,paused,pause_reason,updated_at) VALUES(?,1,TRUE,?,?) ON CONFLICT(session_id) DO UPDATE SET paused=TRUE,pause_reason=excluded.pause_reason,revision=session_message_queues.revision+1,updated_at=excluded.updated_at"), sid, DeletingChild, at)
		return err
	})
	return prior, err
}

func (s Store) RestoreWorkspaceQueue(ctx context.Context, sid string, prior State) error {
	return s.write(ctx, sid, func(q queryer) error {
		_, err := q.ExecContext(ctx, s.query("UPDATE session_message_queues SET revision=revision+1,paused=?,pause_reason=?,updated_at=? WHERE session_id=? AND pause_reason=?"), prior.Paused, prior.PauseReason, now(), sid, DeletingChild)
		return err
	})
}
