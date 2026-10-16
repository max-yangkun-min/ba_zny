//go:build windows

package workspace

import (
	"errors"
	"io/fs"
	"path/filepath"
)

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
		_ = child.Close()
		return nil, err
	}
	return &PinnedRoot{path: path, source: path, file: child}, nil
}
