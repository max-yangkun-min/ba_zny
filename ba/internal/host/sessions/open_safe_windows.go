//go:build windows

package sessions

import (
	"golang.org/x/sys/windows"
	"os"
	"path/filepath"
	"strings"
)

func openHistoryNoFollow(root, relative string) (*os.File, error) {
	path, err := SafePath(root, relative)
	if err != nil {
		return nil, err
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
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
	resolvedPath, err := filepath.EvalSymlinks(path)
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	resolvedPath = filepath.Clean(normalizeWindowsHandlePath(resolvedPath))
	rel, err := filepath.Rel(resolvedRoot, resolvedPath)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		_ = f.Close()
		return nil, ErrPathChanged
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	if !info.Mode().IsRegular() {
		_ = f.Close()
		return nil, ErrNotRegular
	}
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
	if !sameWindowsPath(resolvedRoot, resolvedHandle) {
		_ = f.Close()
		return nil, ErrPathChanged
	}
	return f, nil
}

func normalizeWindowsHandlePath(path string) string {
	if len(path) >= 8 && strings.EqualFold(path[:8], `\\?\UNC\`) {
		return `\\` + path[8:]
	}
	return strings.TrimPrefix(path, `\\?\`)
}

func sameWindowsPath(root, path string) bool {
	rel, err := filepath.Rel(root, path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}
