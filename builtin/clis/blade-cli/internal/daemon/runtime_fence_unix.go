//go:build !windows

package daemon

import (
	"os"
	"path/filepath"
)

func commitRuntimeRecord(temporary, target string) error {
	if err := os.Rename(temporary, target); err != nil {
		return err
	}
	// Include the newly created ledger/.blade directory entries as well as the file.
	directory := filepath.Dir(target)
	for i := 0; i < 3; i++ {
		handle, err := os.Open(directory)
		if err != nil {
			return err
		}
		err = handle.Sync()
		closeErr := handle.Close()
		if err != nil {
			return err
		}
		if closeErr != nil {
			return closeErr
		}
		directory = filepath.Dir(directory)
	}
	return nil
}

func normalizeRuntimeCanonicalPath(path string) string { return filepath.Clean(path) }
