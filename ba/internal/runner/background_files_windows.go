package runner

import (
	"errors"
	"os"
)

// Background execution is a Unix sandbox capability. Keep Windows analysis
// buildable without pretending to provide the same durability or locking.
func renameBackgroundFile(_ *os.Root, _, _ string) error {
	return errors.New("background file publication requires a Unix sandbox")
}

func lockBackgroundBudgetFile(file *os.File) (func(), error) {
	_ = file.Close()
	return nil, errors.New("background budget locking requires a Unix sandbox")
}
