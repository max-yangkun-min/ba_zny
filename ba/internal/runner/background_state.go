package runner

import (
	"context"
	"errors"
	"os"
)

// HasPendingBackground uses the existing per-session index and notification
// marker. Memory review waits until completion has been delivered to the run.
func HasPendingBackground(ctx context.Context, workspace, sid string, commandForTask func(BackgroundTask) BackgroundCommand) (bool, error) {
	tasks, err := BackgroundTasksForSession(workspace, sid)
	if err != nil {
		return false, err
	}
	for _, task := range tasks {
		result, notified, err := ObserveBackgroundTask(ctx, task, nil, false)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return false, err
		}
		if notified || result.Status == "cancelled" || result.Status == "lost" {
			continue
		}
		if commandForTask != nil && (result.Status == "running" || result.Status == "cancelling") {
			// An unmarked PGID is not proof that its wrapper is still alive.
			// A confirmed absence is terminal; an unavailable probe keeps waiting.
			checked, marked, err := ObserveBackgroundTask(ctx, task, commandForTask(task), true)
			if err != nil {
				return false, err
			}
			if marked || checked.Status == "cancelled" || checked.Status == "lost" {
				continue
			}
		}
		return true, nil
	}
	return false, nil
}
