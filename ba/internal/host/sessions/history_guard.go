package sessions

import (
	"errors"
	"os"
)

// HistoryGuard owns the same nonblocking sidecar lock as Writer, without
// opening, repairing or migrating session.jsonl. Keep it until cleanup ends.
type HistoryGuard struct {
	root *os.Root
	lock *os.File
}

func TryHistoryGuard(workspace, sessionID string) (*HistoryGuard, error) {
	if err := validateHistorySessionID(sessionID); err != nil {
		return nil, err
	}
	root, err := openSessionHistoryRoot(workspace, sessionID)
	if err != nil {
		return nil, err
	}
	lock, err := openImageHistoryLock(root, ".session.jsonl.lock")
	if err != nil {
		root.Close()
		return nil, err
	}
	if err = lockSessionHistory(lock); err != nil {
		lock.Close()
		root.Close()
		return nil, err
	}
	return &HistoryGuard{root: root, lock: lock}, nil
}
func (g *HistoryGuard) Close() error { return errors.Join(g.lock.Close(), g.root.Close()) }

// HistoryBusy probes the writer's nonblocking lock and releases it immediately.
// Errors mean the writer state is unknown; they must not be treated as idle.
func HistoryBusy(workspace, sessionID string) (bool, error) {
	guard, err := TryHistoryGuard(workspace, sessionID)
	if errors.Is(err, ErrHistoryBusy) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	return false, guard.Close()
}
