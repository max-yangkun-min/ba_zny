//go:build !windows

package sessions

import (
	"golang.org/x/sys/unix"
	"os"
)

func lockConfigurationRead(file *os.File) error {
	return unix.Flock(int(file.Fd()), unix.LOCK_SH)
}
