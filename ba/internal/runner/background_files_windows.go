package runner

import (
	"errors"
	"os"
)

func renameBackgroundFile(_ *os.Root, _, _ string) error {
	return errors.New("background file publication requires a Unix sandbox")
}

func lockBackgroundBudgetFile(file *os.File) (func(), error) {
	_ = file.Close()
	return nil, errors.New("background budget locking requires a Unix sandbox")
}
