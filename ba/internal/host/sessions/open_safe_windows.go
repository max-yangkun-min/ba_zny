//go:build windows

package sessions

import (
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

// windowsFileIdentity is stable across a rename and lets the history reader
// detect a directory tree being replaced after its path was checked.  A path
// check alone is insufficient on Windows: a junction can be installed between
// the check and the subsequent os.Open call.
type windowsFileIdentity struct {
	volume uint32
	high   uint32
	low    uint32
}

func windowsFileID(file *os.File) (windowsFileIdentity, error) {
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(windows.Handle(file.Fd()), &info); err != nil {
		return windowsFileIdentity{}, err
	}
	return windowsFileIdentity{
		volume: info.VolumeSerialNumber,
		high:   info.FileIndexHigh,
		low:    info.FileIndexLow,
	}, nil
}

func sameWindowsFileID(left, right windowsFileIdentity) bool {
	return left == right
}

func windowsPathsEqual(left, right string) bool {
	left = filepath.Clean(normalizeWindowsHandlePath(left))
	right = filepath.Clean(normalizeWindowsHandlePath(right))
	return strings.EqualFold(left, right)
}

func windowsHandleStable(file *os.File, expected windowsFileIdentity) error {
	actual, err := windowsFileID(file)
	if err != nil {
		return err
	}
	if !sameWindowsFileID(actual, expected) {
		return ErrPathChanged
	}
	return nil
}

func windowsHandlePath(file *os.File) (string, error) {
	buffer := make([]uint16, 4096)
	var n uint32
	for {
		var err error
		n, err = windows.GetFinalPathNameByHandle(
			windows.Handle(file.Fd()), &buffer[0], uint32(len(buffer)), 0,
		)
		if err != nil {
			return "", err
		}
		if n < uint32(len(buffer)) {
			break
		}
		buffer = make([]uint16, n+1)
	}
	// Keep the extended-length prefix for subsequent filesystem operations.
	// Comparison helpers normalize it on their private copies, but stripping it
	// here would change Win32 parsing for paths containing trailing dots/spaces
	// or reserved names.
	return filepath.Clean(windows.UTF16ToString(buffer[:n])), nil
}

// openWindowsDirectoryUnder opens path and proves that the resulting handle
// still resolves below the already-open parent. The caller separately keeps
// the parent identity and checks it before/after each child operation.
func openWindowsDirectoryUnder(path, parentFinalPath string) (*os.File, string, windowsFileIdentity, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, "", windowsFileIdentity{}, err
	}
	closeOnError := func(err error) (*os.File, string, windowsFileIdentity, error) {
		_ = file.Close()
		return nil, "", windowsFileIdentity{}, err
	}
	info, err := file.Stat()
	if err != nil {
		return closeOnError(err)
	}
	if !info.IsDir() {
		return closeOnError(ErrNotRegular)
	}
	finalPath, err := windowsHandlePath(file)
	if err != nil {
		return closeOnError(err)
	}
	if parentFinalPath != "" && !sameWindowsPath(parentFinalPath, finalPath) {
		return closeOnError(ErrPathChanged)
	}
	identity, err := windowsFileID(file)
	if err != nil {
		return closeOnError(err)
	}
	return file, finalPath, identity, nil
}

func openWindowsFileUnder(rootFinalPath, relative string) (*os.File, error) {
	path, err := SafePath(rootFinalPath, relative)
	if err != nil {
		return nil, err
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	closeOnError := func(err error) (*os.File, error) {
		_ = file.Close()
		return nil, err
	}
	info, err := file.Stat()
	if err != nil {
		return closeOnError(err)
	}
	if !info.Mode().IsRegular() {
		return closeOnError(ErrNotRegular)
	}
	finalPath, err := windowsHandlePath(file)
	if err != nil {
		return closeOnError(err)
	}
	expectedPath := filepath.Join(rootFinalPath, filepath.Clean(relative))
	// Reparse points must not redirect even to another location inside the
	// history root. Comparing with the exact lexical target closes that race;
	// the broader containment check is retained for clarity and defense in
	// depth should path normalization ever change.
	if !sameWindowsPath(rootFinalPath, finalPath) || !windowsPathsEqual(expectedPath, finalPath) {
		return closeOnError(ErrPathChanged)
	}
	return file, nil
}

func openHistoryNoFollow(root, relative string) (*os.File, error) {
	anchor, err := openWindowsStableDirectory(root)
	if err != nil {
		return nil, err
	}
	defer anchor.close()
	return anchor.openFile(relative)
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
