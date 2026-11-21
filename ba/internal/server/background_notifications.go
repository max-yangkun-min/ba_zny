package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

func (q queueBusiness) scanBackground(ctx context.Context, background *sessionBackground) error {
	tasks, err := runner.BackgroundTasks(q.workspace)
	if err != nil {
		return err
	}
	var firstErr error
	for _, task := range tasks {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := q.queueBackgroundNotice(ctx, background, task); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

func (q queueBusiness) queueBackgroundNotice(ctx context.Context, background *sessionBackground, task runner.BackgroundTask) error {
	command := background.taskCommand(task)
	completion, notified, err := runner.ObserveBackgroundTask(ctx, task, command, false)
	if err != nil || notified || (completion.Status != "succeeded" && completion.Status != "failed") {
		// An unavailable sandbox is not evidence of completion.
		return nil
	}

	var owner string
	err = q.store.DB.QueryRowContext(ctx, "SELECT user_id FROM sessions WHERE id="+sqlBind(q.store.Postgres, 1), task.SessionID).Scan(&owner)
	if errors.Is(err, sql.ErrNoRows) {
		runner.UnregisterBackgroundTask(q.workspace, task.SessionID, task.TaskID)
		return nil
	}
	if err != nil {
		return err
	}
	if owner != task.UserID {
		return fmt.Errorf("background task %s does not belong to the session owner", task.TaskID)
	}
	if task.Replay {
		return runner.MarkBackgroundNotified(ctx, q.workspace, task, command)
	}

	history, err := sessions.ReadRootMetadataAt(q.workspace, task.SessionID)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if runner.BackgroundInputPresent(history.Entries, runner.BackgroundNotificationID(task)) {
		return runner.MarkBackgroundNotified(ctx, q.workspace, task, command)
	}

	eventID := "bg-notify:" + runner.BackgroundNotificationID(task)
	receipt, err := q.store.Prepared(ctx, task.SessionID, eventID)
	if err != nil {
		return err
	}
	if receipt.Status != "accepted" {
		snapshot, _ := json.Marshal(runner.BackgroundPublic(completion))
		source := sessions.InputSource{
			Kind: "bg_bash", EventID: eventID, TaskID: task.TaskID, Nonce: task.RunNonce, BackgroundTask: snapshot,
		}
		options, _ := json.Marshal(map[string]any{"queue_when_running": false, "batch_key": "background-notices", "input_source": source})
		message, _ := json.Marshal(runner.BackgroundPrompt(completion))
		_, err = q.store.EnqueueInputWithMeta(ctx, task.SessionID, eventID, message, options, nil, "", chatqueue.InputMeta{InputKind: "system"})
		if err != nil {
			var conflict *chatqueue.Conflict
			if !errors.As(err, &conflict) {
				return err
			}
			// Another scanner may have recorded the task's public snapshot.
			receipt, err = q.store.Prepared(ctx, task.SessionID, eventID)
			if err != nil || receipt.Status != "accepted" {
				return errors.Join(conflict, err)
			}
		}
	}
	_ = q.notify(ctx, task.SessionID)
	return runner.MarkBackgroundNotified(ctx, q.workspace, task, command)
}
