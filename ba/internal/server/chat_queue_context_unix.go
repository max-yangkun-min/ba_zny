//go:build !windows

package server

import (
	"golang.org/x/sys/unix"
	"os"
)

func lockQueueContextFile(root *os.Root, name string) (func(), error) {
	file, err := root.OpenFile(name, os.O_CREATE|os.O_RDWR|unix.O_NOFOLLOW, 0600)
	if err != nil {
		return nil, err
	}
	if err = unix.Flock(int(file.Fd()), unix.LOCK_EX); err != nil {
		file.Close()
		return nil, err
	}
	return func() { file.Close() }, nil
}
