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
	if pin == nil || pin.file == nil {
		return nil, fs.ErrNotExist
	}
	// Walk from the already-pinned root handle. A pathname Lstat followed by
	// an os.Open leaves a junction/reparse replacement window on Windows; a
	// replacement can even point back inside the workspace and bypass the
	// protected .blade subtree while still passing a final-path containment
	// check. NtCreateFile with RootDirectory and OBJ_DONT_REPARSE makes every
	// component lookup atomic with respect to that parent handle.
	parts, err := mutationRelativeParts(root, path, pin)
	if err != nil {
		return nil, err
	}
	current, err := openReadRoot(root, pin)
	if err != nil {
		return nil, err
	}
	for _, part := range parts {
		next, info, openErr := openReadEntry(current, part, false)
		_ = current.Close()
		if openErr != nil {
			return nil, openErr
		}
		if !info.IsDir() {
			_ = next.Close()
			return nil, ErrNotDirectory
		}
		current = next
	}
	return current, nil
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
