package runner

import (
	"errors"
	"os"
)

// HasPendingBackground uses the existing per-session index and notification
// marker. Memory review waits until completion has been delivered to the run.
func HasPendingBackground(workspace, sid string) (bool, error) {
	tasks, err := backgroundTasksForSession(workspace, sid)
	if err != nil {
		return false, err
	}
	for _, task := range tasks {
		root, err := taskRoot(task)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return false, err
		}
		_, err = root.Stat("notified")
		root.Close()
		if errors.Is(err, os.ErrNotExist) {
			return true, nil
		}
		if err != nil {
			return false, err
		}
	}
	return false, nil
}
