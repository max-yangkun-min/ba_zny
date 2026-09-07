//go:build !windows

package workspace

import (
	"errors"
	"io/fs"
)

func secureEntryExists(root, path string, pin *PinnedRoot) (bool, error) {
	parent, name, err := openMutationParent(root, path, false, pin)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	defer parent.Close()
	_, err = mutationStatAt(parent, name)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, nil
}
