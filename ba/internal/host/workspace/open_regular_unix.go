//go:build !windows

package workspace

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/fsopen"
	"golang.org/x/sys/unix"
)

// openRegularNoFollow resolves and opens a file relative to a stable root
// descriptor.  O_NOFOLLOW is applied to every component and O_NONBLOCK keeps
// a FIFO from blocking the HTTP worker before its type can be rejected.
func openRegularNoFollow(root, path string, pins ...*PinnedRoot) (*os.File, error) {
	var pin *PinnedRoot
	if len(pins) > 0 {
		pin = pins[0]
	}
	if pin == nil {
		var err error
		pin, err = pinUntrustedRoot(root)
		if err != nil {
			return nil, err
		}
		defer pin.Close()
	}
	if pin.file == nil {
		return nil, fs.ErrNotExist
	}
	rel, canonicalPath, err := relativePinnedPath(pin, root, path)
	if err != nil {
		return nil, err
	}
	if rel == "." {
		return nil, ErrNotRegular
	}
	current, err := dupRootFile(pin.file)
	if err != nil {
		return nil, err
	}
	parts := strings.Split(rel, string(filepath.Separator))
	for i, part := range parts {
		if part == "" || part == "." || part == ".." {
			_ = current.Close()
			return nil, ErrOutsideRoot
		}
		if err := rejectSymlinkAt(int(current.Fd()), part); err != nil {
			_ = current.Close()
			return nil, err
		}
		var next int
		var openErr error
		if i < len(parts)-1 {
			next, openErr = unix.Openat(int(current.Fd()), part, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC|unix.O_NONBLOCK|unix.O_DIRECTORY, 0)
		} else {
			next, openErr = fsopen.OpenatRegular(int(current.Fd()), part)
		}
		_ = current.Close()
		if openErr != nil {
			return nil, mapOpenError(openErr)
		}
		name := canonicalPath
		if i < len(parts)-1 {
			name = filepath.Dir(name)
		}
		current = os.NewFile(uintptr(next), name)
	}
	var stat unix.Stat_t
	if err := unix.Fstat(int(current.Fd()), &stat); err != nil {
		_ = current.Close()
		return nil, err
	}
	if stat.Mode&unix.S_IFMT != unix.S_IFREG {
		_ = current.Close()
		return nil, ErrNotRegular
	}
	return current, nil
}

func mapOpenError(err error) error {
	if errors.Is(err, unix.ELOOP) {
		return ErrSymlink
	}
	if errors.Is(err, unix.ENOTDIR) {
		return ErrNotRegular
	}
	return err
}
