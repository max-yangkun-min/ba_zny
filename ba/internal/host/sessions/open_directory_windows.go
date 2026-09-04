//go:build windows

package sessions

import (
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

func openHistoryDirectory(root, relative string) (*os.File, error) {
	path, err := SafePath(root, relative)
	if err != nil {
		return nil, err
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	if !info.IsDir() {
		_ = f.Close()
		return nil, ErrNotRegular
	}
	absoluteRoot, err := filepath.Abs(root)
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	resolvedRoot, err := filepath.EvalSymlinks(absoluteRoot)
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	resolvedRoot = filepath.Clean(normalizeWindowsHandlePath(resolvedRoot))
	handlePath := make([]uint16, 4096)
	var n uint32
	for {
		n, err = windows.GetFinalPathNameByHandle(windows.Handle(f.Fd()), &handlePath[0], uint32(len(handlePath)), 0)
		if err != nil {
			_ = f.Close()
			return nil, err
		}
		if n < uint32(len(handlePath)) {
			break
		}
		handlePath = make([]uint16, n+1)
	}
	resolvedHandle := filepath.Clean(normalizeWindowsHandlePath(windows.UTF16ToString(handlePath[:n])))
	rel, err := filepath.Rel(resolvedRoot, resolvedHandle)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		_ = f.Close()
		return nil, ErrPathChanged
	}
	return f, nil
}
