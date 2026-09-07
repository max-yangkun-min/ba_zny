//go:build windows

package workspace

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"

	"golang.org/x/sys/windows"
)

func openPinnedRootPlatform(path string, followRootSymlink bool) (*PinnedRoot, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	abs = filepath.Clean(abs)
	if !followRootSymlink {
		file, err := openWindowsNoFollow(abs, true)
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				return &PinnedRoot{path: abs, source: abs}, nil
			}
			return nil, err
		}
		if err := rejectWindowsReparse(file); err != nil {
			_ = file.Close()
			return nil, err
		}
		canonical, err := finalWindowsHandlePath(file)
		if err != nil {
			_ = file.Close()
			return nil, err
		}
		return &PinnedRoot{path: canonical, source: abs, file: file}, nil
	}
	name, err := windows.UTF16PtrFromString(abs)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateFile(
		name,
		windows.GENERIC_READ,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS,
		0,
	)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(h), abs)
	canonical, err := finalWindowsHandlePath(file)
	if err != nil {
		_ = file.Close()
		return nil, err
	}
	return &PinnedRoot{path: canonical, source: abs, file: file}, nil
}

func dupRootFile(file *os.File) (*os.File, error) {
	if file == nil {
		return nil, fs.ErrNotExist
	}
	var duplicate windows.Handle
	process := windows.CurrentProcess()
	if err := windows.DuplicateHandle(
		process,
		windows.Handle(file.Fd()),
		process,
		&duplicate,
		0,
		false,
		windows.DUPLICATE_SAME_ACCESS,
	); err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(duplicate), file.Name()), nil
}
