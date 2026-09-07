//go:build windows

package workspace

import (
	"io/fs"
	"os"
)

func openRegularNoFollow(root, path string, pins ...*PinnedRoot) (*os.File, error) {
	pin, cleanup, err := windowsRootPin(root, pins...)
	if err != nil {
		return nil, err
	}
	defer cleanup()
	if pin == nil || pin.file == nil {
		return nil, fs.ErrNotExist
	}
	// Use the pinned directory handle for every component. Checking ancestors
	// with os.Lstat and then reopening a pathname permits a concurrent junction
	// replacement to redirect a read (including into an in-root .blade tree)
	// while still satisfying a final containment check.
	parts, err := mutationRelativeParts(root, path, pin)
	if err != nil {
		return nil, err
	}
	if len(parts) == 0 {
		return nil, ErrNotRegular
	}
	current, err := openReadRoot(root, pin)
	if err != nil {
		return nil, err
	}
	for index, part := range parts {
		next, info, openErr := openReadEntry(current, part, false)
		_ = current.Close()
		if openErr != nil {
			return nil, openErr
		}
		if index == len(parts)-1 {
			if !info.Mode().IsRegular() {
				_ = next.Close()
				return nil, ErrNotRegular
			}
			return next, nil
		}
		if !info.IsDir() {
			_ = next.Close()
			return nil, ErrNotRegular
		}
		current = next
	}
	return nil, ErrNotRegular
}
