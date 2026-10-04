//go:build !windows

package runner

import (
	"os"

	"golang.org/x/sys/unix"
)

func renameBackgroundFile(root *os.Root, tmp, name string) error {
	folder, err := root.Open(".")
	if err != nil {
		return err
	}
	defer folder.Close()
	if err := unix.Renameat(int(folder.Fd()), tmp, int(folder.Fd()), name); err != nil {
		return err
	}
	return folder.Sync()
}

func lockBackgroundBudgetFile(file *os.File) (func(), error) {
	if err := unix.Flock(int(file.Fd()), unix.LOCK_EX); err != nil {
		file.Close()
		return nil, err
	}
	return func() { _ = unix.Flock(int(file.Fd()), unix.LOCK_UN); _ = file.Close() }, nil
}
