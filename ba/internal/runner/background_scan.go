package runner

import (
	"context"
	"errors"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

// ScanBackground submits completed tasks from the durable index. The session
// file lock, rather than an expiring lease, decides whether a chat owns the
// session. A run already holding the lock consumes notifications itself.
func (r Redis) ScanBackground(ctx context.Context, workspace string) error {
	tasks, err := BackgroundTasks(workspace)
	if err != nil {
		return err
	}
	for _, task := range tasks {
		if err := ctx.Err(); err != nil {
			return err
		}
		completion, ready, err := CheckBackgroundTask(task)
		if err != nil {
			logBackgroundError("scan completion", task, err)
		}
		if err != nil || !ready || (completion.Status != "succeeded" && completion.Status != "failed") {
			continue
		}
		writer, err := (HistoryWrites{Workspace: workspace, Queue: r}).Open(ctx, task.SessionID)
		if errors.Is(err, sessions.ErrHistoryBusy) {
			continue
		}
		if err != nil {
			logBackgroundError("open history", task, err)
			continue
		}
		// The completed task may have been consumed by a run while we waited
		// for the session lock. Re-read its marker and log under that lock.
		completion, ready, err = CheckBackgroundTask(task)
		if err != nil {
			logBackgroundError("scan completion", task, err)
		}
		if err != nil || !ready || (completion.Status != "succeeded" && completion.Status != "failed") {
			_ = closeBackgroundWriter(writer, task)
			continue
		}
		entries, err := writer.Entries()
		if err != nil {
			logBackgroundError("read history", task, err)
			_ = closeBackgroundWriter(writer, task)
			continue
		}
		if waitingForAnswer(entries) {
			_ = closeBackgroundWriter(writer, task)
			continue
		}
		if backgroundInputPresent(entries, BackgroundNotificationID(task)) {
			_ = MarkBackgroundNotified(workspace, task)
			_ = closeBackgroundWriter(writer, task)
			continue
		}
		request := RunRequest{SessionID: task.SessionID, UserID: task.UserID,
			RunID: BackgroundRunID(task), Kind: "start", BackgroundTaskID: task.TaskID,
			NotificationID: BackgroundNotificationID(task),
			Input:          &ChatInput{StartReason: "background-completion"}}
		// This short Redis marker only throttles unclaimed duplicate deliveries.
		// The notification ID and run_start in the log provide durable dedupe.
		key := "bg:queued:" + request.RunID
		claimed, err := r.Client.SetNX(ctx, key, "1", 20*time.Second).Result()
		if err == nil && claimed {
			if _, err = r.SubmitRun(ctx, request); err != nil {
				_ = r.Client.Del(ctx, key).Err()
			}
		}
		closeErr := closeBackgroundWriter(writer, task)
		if err != nil {
			logBackgroundError("queue notification", task, err)
			return err
		}
		if closeErr != nil {
			return closeErr
		}
	}
	return nil
}

func closeBackgroundWriter(writer *sessions.Writer, task BackgroundTask) error {
	err := writer.Close()
	if err != nil {
		logBackgroundError("close history", task, err)
	}
	return err
}
