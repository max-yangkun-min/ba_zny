package sessions

import (
	"errors"
	"os"
	"strings"
)

// OpenPurgeWriter holds the usual sidecar for cleanup of an already deleted
// session, including incomplete legacy directories. The caller must check the
// authoritative database again while this writer is held before deleting files.
// It does not repair, migrate or append to a possibly corrupt old log.
func OpenPurgeWriter(workspace, sessionID string) (*Writer, error) {
	if err := validateHistorySessionID(sessionID); err != nil {
		return nil, err
	}
	// Unlike a normal writer this accepts an incomplete layout. Preserve the
	// project-cleanup boundary: shared user homes and platform state are never
	// orphan sessions, even if no sessions row has that name.
	if strings.EqualFold(sessionID, "users") || strings.HasPrefix(sessionID, ".") {
		return nil, ErrPathOutsideRoot
	}
	root, err := os.OpenRoot(workspace)
	if err != nil {
		return nil, err
	}
	for i, name := range []string{sessionID, ".blade", "history"} {
		if i > 0 {
			if err = root.Mkdir(name, 0700); err != nil && !errors.Is(err, os.ErrExist) {
				root.Close()
				return nil, err
			}
		}
		info, e := root.Lstat(name)
		if e != nil {
			root.Close()
			return nil, e
		}
		if info.Mode()&os.ModeSymlink != 0 {
			root.Close()
			return nil, ErrSymlink
		}
		child, e := root.OpenRoot(name)
		root.Close()
		if e != nil {
			return nil, e
		}
		opened, e := child.Stat(".")
		if e != nil {
			child.Close()
			return nil, e
		}
		if !os.SameFile(info, opened) {
			child.Close()
			return nil, ErrPathChanged
		}
		root = child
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
	return &Writer{root: root, lock: lock, sessionID: sessionID}, nil
}
