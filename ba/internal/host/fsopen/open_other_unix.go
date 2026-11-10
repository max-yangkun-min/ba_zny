//go:build !linux && !windows

package fsopen

import "golang.org/x/sys/unix"

// OpenatRegular opens name under dirFD read-only, without following a final
// link and without blocking on a FIFO. Busy-file retry is Linux-only.
func OpenatRegular(dirFD int, name string) (int, error) {
	return unix.Openat(dirFD, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC|unix.O_NONBLOCK, 0)
}
