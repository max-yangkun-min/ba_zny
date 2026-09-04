//go:build !windows

package sessions

import (
	"errors"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

func openHistoryDirectory(root, relative string) (*os.File, error) {
	clean := filepath.Clean(relative)
	if filepath.IsAbs(relative) || clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return nil, ErrPathOutsideRoot
	}
	fd, err := unix.Open(root, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	for _, part := range strings.Split(clean, string(filepath.Separator)) {
		next, openErr := unix.Openat(fd, part, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
		_ = unix.Close(fd)
		if openErr != nil {
			if errors.Is(openErr, unix.ELOOP) {
				return nil, ErrSymlink
			}
			if errors.Is(openErr, unix.ENOTDIR) {
				return nil, ErrNotRegular
			}
			return nil, openErr
		}
		fd = next
	}
	return os.NewFile(uintptr(fd), filepath.Base(clean)), nil
}
