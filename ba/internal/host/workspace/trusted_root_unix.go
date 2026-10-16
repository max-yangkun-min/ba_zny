//go:build !windows

package workspace

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

var errPinnedRootChanged = errors.New("workspace root changed while pinning")

func openPinnedRootPlatform(path string, followRootSymlink bool) (*PinnedRoot, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	abs = filepath.Clean(abs)
	flags := unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC | unix.O_NONBLOCK
	if !followRootSymlink {
		flags |= unix.O_NOFOLLOW
	}
	fd, err := unix.Open(abs, flags, 0)
	if err != nil {
		if !followRootSymlink && errors.Is(err, unix.ENOENT) {
			canonical, canonicalErr := canonicalParentPath(abs)
			if canonicalErr != nil {
				canonical = abs
			}
			return &PinnedRoot{path: canonical, source: abs}, nil
		}
		if errors.Is(err, unix.ELOOP) {
			return nil, ErrSymlink
		}
		if errors.Is(err, unix.ENOTDIR) {
			if !followRootSymlink {
				if info, statErr := os.Lstat(abs); statErr == nil && info.Mode()&os.ModeSymlink != 0 {
					return nil, ErrSymlink
				}
			}
			return nil, ErrNotDirectory
		}
		return nil, err
	}
	file := os.NewFile(uintptr(fd), abs)
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, err
	}
	if !info.IsDir() {
		_ = file.Close()
		return nil, ErrNotDirectory
	}
	if !followRootSymlink {
		// Evaluate only the parent, never the root component itself. This keeps
		// harmless platform aliases such as macOS /var -> /private/var from
		// breaking containment while a root symlink still fails closed at Open.
		canonical, canonicalErr := canonicalParentPath(abs)
		if canonicalErr != nil {
			_ = file.Close()
			return nil, canonicalErr
		}
		current, statErr := os.Stat(canonical)
		if statErr != nil {
			_ = file.Close()
			return nil, statErr
		}
		if !os.SameFile(info, current) {
			_ = file.Close()
			return nil, errPinnedRootChanged
		}
		return &PinnedRoot{path: canonical, source: abs, file: file}, nil
	}
	canonical, err := canonicalTrustedPath(abs, info)
	if err != nil {
		_ = file.Close()
		return nil, err
	}
	return &PinnedRoot{path: canonical, source: abs, file: file}, nil
}

func canonicalParentPath(path string) (string, error) {
	parent, err := filepath.EvalSymlinks(filepath.Dir(path))
	if err != nil {
		return "", err
	}
	parent, err = filepath.Abs(parent)
	if err != nil {
		return "", err
	}
	return filepath.Clean(filepath.Join(parent, filepath.Base(path))), nil
}

func canonicalTrustedPath(path string, opened os.FileInfo) (string, error) {
	canonical, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", err
	}
	canonical, err = filepath.Abs(canonical)
	if err != nil {
		return "", err
	}
	canonical = filepath.Clean(canonical)
	current, err := os.Stat(path)
	if err != nil {
		return "", err
	}
	if !os.SameFile(opened, current) {
		return "", errPinnedRootChanged
	}
	return canonical, nil
}

func dupRootFile(file *os.File) (*os.File, error) {
	if file == nil {
		return nil, fs.ErrNotExist
	}
	fd, err := unix.Openat(int(file.Fd()), ".", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(fd), file.Name()), nil
}
