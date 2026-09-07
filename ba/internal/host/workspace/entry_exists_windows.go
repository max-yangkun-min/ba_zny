//go:build windows

package workspace

import (
	"errors"
	"io/fs"
)

func secureEntryExists(root, path string, pin *PinnedRoot) (bool, error) {
	parts, err := mutationRelativeParts(root, path, pin)
	if err != nil {
		return false, err
	}
	if len(parts) == 0 {
		return true, nil
	}
	parent, name, err := openMutationParent(root, path, false, pin)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer parent.Close()
	entry, _, err := openMutationEntry(parent, name, false)
	if errors.Is(err, ErrSymlink) {
		// Lstat-style existence checks treat a final reparse point as an
		// occupied name.  Do not open it with follow semantics merely to
		// answer this hint; the eventual exclusive create will reject it.
		return true, nil
	}
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, entry.Close()
}
