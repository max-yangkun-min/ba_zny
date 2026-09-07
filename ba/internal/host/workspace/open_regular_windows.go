//go:build windows

package workspace

import (
	"io/fs"
	"os"
	"path/filepath"
)

func openRegularNoFollow(root, path string, pins ...*PinnedRoot) (*os.File, error) {
	pin, cleanup, err := windowsRootPin(root, pins...)
	if err != nil {
		return nil, err
	}
	defer cleanup()
	if pin.file == nil {
		return nil, fs.ErrNotExist
	}
	// A PinnedRoot keeps the original directory handle alive, but Windows has
	// no openat(2) equivalent.  Verify that the pathname we are about to walk
	// still denotes that same object before doing any descendant lookup.  The
	// same check is repeated after the final open below to close the window in
	// which the workspace pathname is replaced during this operation.
	if err := verifyWindowsPinnedRoot(pin); err != nil {
		return nil, err
	}
	canonicalRoot := filepath.Clean(pin.path)
	rel, err := relativeWindowsPinnedPath(pin, root, path)
	if err != nil {
		return nil, err
	}
	parts := splitRelative(rel)
	current := canonicalRoot
	for i, part := range parts {
		current = filepath.Join(current, part)
		info, statErr := os.Lstat(current)
		if statErr != nil {
			return nil, statErr
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return nil, ErrSymlink
		}
		if i == len(parts)-1 {
			if !info.Mode().IsRegular() {
				return nil, ErrNotRegular
			}
			break
		}
		if !info.IsDir() {
			return nil, ErrNotRegular
		}
	}
	if len(parts) == 0 {
		return nil, ErrNotRegular
	}
	finalPath := filepath.Clean(filepath.Join(canonicalRoot, rel))
	f, err := openWindowsNoFollow(finalPath, false)
	if err != nil {
		return nil, err
	}
	if err := rejectWindowsReparse(f); err != nil {
		_ = f.Close()
		return nil, err
	}
	if err := verifyWindowsPinnedRoot(pin); err != nil {
		_ = f.Close()
		return nil, err
	}
	if err := verifyWindowsHandle(canonicalRoot, f); err != nil {
		_ = f.Close()
		return nil, err
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	if !info.Mode().IsRegular() {
		_ = f.Close()
		return nil, ErrNotRegular
	}
	return f, nil
}
