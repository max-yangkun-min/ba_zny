//go:build windows

package sessions

import (
	"golang.org/x/sys/windows"
	"os"
)

func lockConfigurationRead(file *os.File) error {
	return windows.LockFileEx(windows.Handle(file.Fd()), 0, 0, 1, 0, &windows.Overlapped{})
}
