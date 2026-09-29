//go:build !windows

package sessions

import (
	"golang.org/x/sys/unix"
	"os"
	"path/filepath"
)

func lockImageHistory(file *os.File) error { return unix.Flock(int(file.Fd()), unix.LOCK_EX) }
func renameImageFile(root *os.Root, from, to string) error {
	parent, err := root.OpenRoot(filepath.Dir(to))
	if err != nil {
		return err
	}
	defer parent.Close()
	directory, err := parent.Open(".")
	if err != nil {
		return err
	}
	defer directory.Close()
	fd := int(directory.Fd())
	if err = unix.Renameat(fd, filepath.Base(from), fd, filepath.Base(to)); err != nil {
		return err
	}
	return directory.Sync()
}

func syncRootDir(root *os.Root) error {
	dir, err := root.Open(".")
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}
