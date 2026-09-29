//go:build !windows

package sessions

import (
	"errors"
	"golang.org/x/sys/unix"
	"os"
)

func lockSessionHistory(file *os.File) error {
	err := unix.Flock(int(file.Fd()), unix.LOCK_EX|unix.LOCK_NB)
	if errors.Is(err, unix.EWOULDBLOCK) {
		return ErrHistoryBusy
	}
	return err
}
