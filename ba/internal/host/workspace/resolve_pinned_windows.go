//go:build windows

package workspace

import (
	"errors"
	"io/fs"
	"path/filepath"
)

// Windows does not have a portable descriptor-relative path walk in the Go
// standard library. Workspace reparse points (junctions/symlinks) are rejected
// at every component, and the open helpers verify both the pinned root object
// and the final handle before returning it. Keep resolution lexical and rooted
// at the captured canonical path; never call EvalSymlinks on a mutable path.
func resolvePinnedReadTarget(pin *PinnedRoot, root, path string) (string, error) {
	return resolvePinnedWindowsTarget(pin, root, path)
}

func resolvePinnedArchiveDirectory(pin *PinnedRoot, root, path string) (string, error) {
	return resolvePinnedWindowsTarget(pin, root, path)
}

func resolvePinnedWindowsTarget(pin *PinnedRoot, root, path string) (string, error) {
	if pin == nil || pin.path == "" {
		return "", ErrSessionMissing
	}
	rel, err := relativeWindowsPinnedPath(pin, root, path)
	if err != nil {
		return "", err
	}
	if rel == "." || rel == "" {
		return filepath.Clean(pin.path), nil
	}
	for _, part := range splitRelative(rel) {
		if part == "" || part == "." || part == ".." {
			return "", ErrOutsideRoot
		}
	}
	return filepath.Clean(filepath.Join(pin.path, rel)), nil
}

// pinSessionLocalRoot mirrors Python's sandbox/.root fallback for a shared
// viewer. Windows handles are still opened through the no-follow helper, and a
// missing child is materialized below the already-pinned parent.
func pinSessionLocalRoot(parent *PinnedRoot) (*PinnedRoot, error) {
	if parent == nil || parent.path == "" {
		return nil, ErrSessionMissing
	}
	path := filepath.Join(parent.path, ".root")
	if parent.file == nil {
		return &PinnedRoot{path: path, source: path}, nil
	}
	if err := verifyWindowsPinnedRoot(parent); err != nil {
		return nil, err
	}
	child, err := openWindowsNoFollow(path, true)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			// The fallback lives below the already-authoritative session root.
			// Materialize it through the pinned root instead of reopening a
			// mutable pathname after the trust decision.
			if ensureErr := secureEnsureDirectory(parent.path, path, parent); ensureErr != nil {
				return nil, ensureErr
			}
			child, err = openWindowsNoFollow(path, true)
			if err != nil {
				return nil, err
			}
		} else {
			return nil, err
		}
	}
	if err := rejectWindowsReparse(child); err != nil {
		_ = child.Close()
		return nil, err
	}
	if err := verifyWindowsPinnedRoot(parent); err != nil {
		// A missing/replaced parent must never turn the fallback into a path
		// selected from the replacement tree. The child itself is closed and
		// reported as unavailable.
		_ = child.Close()
		return nil, err
	}
	return &PinnedRoot{path: path, source: path, file: child}, nil
}
