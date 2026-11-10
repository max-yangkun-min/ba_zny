//go:build linux

package fsopen

import (
	"errors"
	"fmt"
	"time"

	"golang.org/x/sys/unix"
)

const regularFlags = unix.O_RDONLY | unix.O_NOFOLLOW | unix.O_CLOEXEC | unix.O_NONBLOCK

// busyBudget bounds the wait for a busy file. A sandbox that wrote the file
// over NFS normally returns its write delegation within a few seconds; one
// that stopped responding must not hold the request until the server revokes it.
var busyBudget = 5 * time.Second

// onBusy lets tests observe that a busy open took the retry path.
var onBusy func()

// OpenatRegular opens name under dirFD read-only, without following a final
// link and without blocking on a FIFO (callers still check the file type).
//
// A file the sandbox just wrote over NFS can hold a write delegation; the
// non-blocking open then fails with EAGAIN while the server recalls it. The
// inode is pinned with O_PATH, must be a regular file, and is reopened
// through /proc, still non-blocking, until the recall completes or the
// budget runs out. #3755 met the same case for connector files.
func OpenatRegular(dirFD int, name string) (int, error) {
	fd, err := unix.Openat(dirFD, name, regularFlags, 0)
	if !errors.Is(err, unix.EAGAIN) {
		return fd, err
	}
	return reopenBusy(dirFD, name, err)
}

func reopenBusy(dirFD int, name string, busy error) (int, error) {
	pinned, err := unix.Openat(dirFD, name, unix.O_PATH|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, err
	}
	defer unix.Close(pinned)
	var before unix.Stat_t
	if err := unix.Fstat(pinned, &before); err != nil {
		return -1, err
	}
	if before.Mode&unix.S_IFMT != unix.S_IFREG {
		return -1, busy
	}
	if onBusy != nil {
		onBusy()
	}
	proc := fmt.Sprintf("/proc/self/fd/%d", pinned)
	deadline := time.Now().Add(busyBudget)
	delay := 10 * time.Millisecond
	for {
		fd, err := unix.Open(proc, regularFlags&^unix.O_NOFOLLOW, 0)
		if err == nil {
			var after unix.Stat_t
			if statErr := unix.Fstat(fd, &after); statErr != nil || after.Dev != before.Dev || after.Ino != before.Ino {
				_ = unix.Close(fd)
				return -1, busy
			}
			return fd, nil
		}
		if !errors.Is(err, unix.EAGAIN) || time.Now().Add(delay).After(deadline) {
			return -1, err
		}
		time.Sleep(delay)
		if delay < 200*time.Millisecond {
			delay *= 2
		}
	}
}
