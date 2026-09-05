//go:build windows

package workspace

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

func openDirectoryNoFollow(root, path string, pins ...*PinnedRoot) (*os.File, error) {
	pin, cleanup, err := windowsRootPin(root, pins...)
	if err != nil {
		return nil, err
	}
	defer cleanup()
	if pin.file == nil {
		return nil, fs.ErrNotExist
	}
	// Path-based descendant opens are only safe while the captured root path
	// still identifies the pinned handle.  Check both before walking and after
	// opening the result; a replacement in either window is rejected.
	if err := verifyWindowsPinnedRoot(pin); err != nil {
		return nil, err
	}
	canonicalRoot := filepath.Clean(pin.path)
	rel, err := relativeWindowsPinnedPath(pin, root, path)
	if err != nil {
		return nil, err
	}
	current := canonicalRoot
	for _, part := range splitRelative(rel) {
		current = filepath.Join(current, part)
		info, statErr := os.Lstat(current)
		if statErr != nil {
			return nil, statErr
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return nil, ErrSymlink
		}
		if !info.IsDir() {
			return nil, ErrNotDirectory
		}
	}
	f, err := openWindowsNoFollow(current, true)
	if err != nil {
		return nil, err
	}
	if err := rejectWindowsReparse(f); err != nil {
		_ = f.Close()
		return nil, err
	}
	if err := verifyWindowsPinnedRoot(pin); err != nil {
		_ = f.Close()
		return nil, err
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	if !info.IsDir() {
		_ = f.Close()
		return nil, ErrNotDirectory
	}
	if err := verifyWindowsHandle(canonicalRoot, f); err != nil {
		_ = f.Close()
		return nil, err
	}
	return f, nil
}

func windowsRootPin(root string, pins ...*PinnedRoot) (*PinnedRoot, func(), error) {
	if len(pins) > 0 && pins[0] != nil {
		return pins[0], func() {}, nil
	}
	pin, err := pinUntrustedRoot(root)
	if err != nil {
		return nil, func() {}, err
	}
	return pin, func() { _ = pin.Close() }, nil
}

func relativeWindowsPinnedPath(pin *PinnedRoot, root, path string) (string, error) {
	rootAbs, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	pathAbs, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	rootAbs = filepath.Clean(rootAbs)
	pathAbs = filepath.Clean(pathAbs)
	canonicalRoot := filepath.Clean(pin.path)
	rel, relErr := filepath.Rel(rootAbs, pathAbs)
	if relErr != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		rel, relErr = filepath.Rel(canonicalRoot, pathAbs)
		if relErr != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return "", ErrOutsideRoot
		}
	}
	return filepath.Clean(rel), nil
}

func readDirectoryInfos(directory *os.File) ([]os.FileInfo, error) {
	return directory.Readdir(-1)
}

func splitRelative(rel string) []string {
	if rel == "." || rel == "" {
		return nil
	}
	return strings.Split(rel, string(filepath.Separator))
}
