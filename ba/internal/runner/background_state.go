package runner

import (
	"context"
	"errors"
	"os"
)

// HasPendingBackground uses the existing per-session index and notification
// marker. Memory review waits until completion has been delivered to the run.
func HasPendingBackground(workspace, sid string) (bool, error) {
	tasks, err := BackgroundTasksForSession(workspace, sid)
	if err != nil {
		return false, err
	}
	for _, task := range tasks {
		result, notified, err := ObserveBackgroundTask(context.Background(), task, nil, false)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return false, err
		}
		if !notified && result.Status != "cancelled" && result.Status != "lost" {
			return true, nil
		}
	}
	return false, nil
}
