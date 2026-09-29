//go:build windows

package sessions

import (
	"golang.org/x/sys/windows"
	"os"
	"path/filepath"
)

func lockImageHistory(file *os.File) error {
	return windows.LockFileEx(windows.Handle(file.Fd()), windows.LOCKFILE_EXCLUSIVE_LOCK, 0, 1, 0, &windows.Overlapped{})
}
func renameImageFile(root *os.Root, from, to string) error {
	return os.Rename(filepath.Join(root.Name(), from), filepath.Join(root.Name(), to))
}

// Windows cannot fsync a directory handle; NTFS journals the entry itself.
func syncRootDir(*os.Root) error { return nil }
