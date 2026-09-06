//go:build windows

package workspace

import "io/fs"

// Windows has no portable openat equivalent.  Keep the operation explicitly
// fail-closed: validate every existing ancestor without following reparse
// points, create missing components one at a time, and revalidate the final
// directory before returning.
func secureEnsureDirectory(root, path string, pin *PinnedRoot) error {
	_, err := windowsMutationPathOptions(root, path, true, false, true, pin)
	if err != nil {
		return err
	}
	directory, err := openMutationDirectory(root, path, true, pin)
	if err != nil {
		if err == fs.ErrNotExist {
			return fs.ErrNotExist
		}
		return err
	}
	return directory.Close()
}
