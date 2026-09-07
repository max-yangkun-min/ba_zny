//go:build windows

package workspace

import (
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

// openWindowsNoFollow opens the final component without following a Windows
// reparse point. Parent components can still change between validation and
// CreateFile, so callers must verify the canonical path of the returned
// handle before reading from it.
func openWindowsNoFollow(path string, directory bool) (*os.File, error) {
	return openWindowsWithFlags(path, directory, windows.FILE_FLAG_OPEN_REPARSE_POINT)
}

// openWindowsFollow opens a directory through its final reparse point. It is
// used only to compare the object currently named by a trusted root path with
// the already-pinned handle; the identity check rejects a replacement before
// the returned handle can be used for a descendant operation.
func openWindowsFollow(path string, directory bool) (*os.File, error) {
	return openWindowsWithFlags(path, directory, 0)
}

func openWindowsWithFlags(path string, directory bool, extraFlags uint32) (*os.File, error) {
	name, err := windows.UTF16PtrFromString(filepath.Clean(path))
	if err != nil {
		return nil, err
	}
	flags := extraFlags
	if directory {
		flags |= windows.FILE_FLAG_BACKUP_SEMANTICS
	}
	h, err := windows.CreateFile(
		name,
		windows.GENERIC_READ,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		flags,
		0,
	)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(h), filepath.Clean(path)), nil
}

func rejectWindowsReparse(file *os.File) error {
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(windows.Handle(file.Fd()), &info); err != nil {
		return err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return ErrSymlink
	}
	return nil
}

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

// verifyWindowsRootIdentity reopens the captured canonical root only to prove
// that its pathname still denotes the same object as the pinned handle. This
// closes the replacement/junction gap on Windows, where the standard library
// has no openat equivalent: a stale path is rejected instead of being used to
// reach a newly created workspace.
func verifyWindowsRootIdentity(pin *PinnedRoot, reopened *os.File) error {
	if pin == nil || pin.file == nil || reopened == nil {
		return nil
	}
	expected, err := windowsFileID(pin.file)
	if err != nil {
		return err
	}
	actual, err := windowsFileID(reopened)
	if err != nil {
		return err
	}
	if expected != actual {
		return ErrOutsideRoot
	}
	return nil
}

func verifyWindowsPinnedRoot(pin *PinnedRoot) error {
	if pin == nil || pin.file == nil {
		return nil
	}
	// Open normally so an explicitly trusted root symlink is compared with the
	// target captured by OpenTrustedRoot. Untrusted roots are never reparse
	// points, but using the same helper keeps the identity check symmetric.
	root, err := openWindowsFollow(filepath.Clean(pin.path), true)
	if err != nil {
		return err
	}
	defer root.Close()
	if err := verifyWindowsRootIdentity(pin, root); err != nil {
		return err
	}
	canonical, err := finalWindowsHandlePath(root)
	if err != nil {
		return err
	}
	if !windowsPathWithin(filepath.Clean(pin.path), canonical) || !strings.EqualFold(filepath.Clean(pin.path), filepath.Clean(canonical)) {
		return ErrOutsideRoot
	}
	return nil
}

func finalWindowsHandlePath(file *os.File) (string, error) {
	buf := make([]uint16, 256)
	for {
		n, err := windows.GetFinalPathNameByHandle(windows.Handle(file.Fd()), &buf[0], uint32(len(buf)), 0)
		if err != nil {
			return "", err
		}
		if n < uint32(len(buf)) {
			return filepath.Clean(normalizeWindowsPath(windows.UTF16ToString(buf[:n]))), nil
		}
		buf = make([]uint16, n+1)
	}
}

func normalizeWindowsPath(path string) string {
	if len(path) >= 8 && strings.EqualFold(path[:8], `\\?\UNC\`) {
		return `\\` + path[8:]
	}
	return strings.TrimPrefix(path, `\\?\`)
}

func windowsPathWithin(root, path string) bool {
	rel, err := filepath.Rel(root, path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// openTrustedWindowsRoot captures the selected root before walking or opening
// a descendant. Keeping the handle open prevents a later junction replacement
// from silently redefining the trust boundary. Its final path also preserves
// the real UNC target of mapped/SUBST drives.
func openTrustedWindowsRoot(root string) (*os.File, string, error) {
	rootFile, err := openWindowsNoFollow(root, true)
	if err != nil {
		return nil, "", err
	}
	if err := rejectWindowsReparse(rootFile); err != nil {
		_ = rootFile.Close()
		return nil, "", err
	}
	canonicalRoot, err := finalWindowsHandlePath(rootFile)
	if err != nil {
		_ = rootFile.Close()
		return nil, "", err
	}
	canonicalRoot = filepath.Clean(normalizeWindowsPath(canonicalRoot))
	// The caller has already selected and canonicalized the workspace root.
	// Opening it again by pathname must not be allowed to redefine that trust
	// boundary if an untrusted process replaces a writable ancestor with a
	// junction between the two operations.  Keep the descriptor for the
	// original object and require its final path to match the selected root.
	expectedRoot := filepath.Clean(normalizeWindowsPath(root))
	if !strings.EqualFold(canonicalRoot, expectedRoot) {
		_ = rootFile.Close()
		return nil, "", ErrOutsideRoot
	}
	return rootFile, canonicalRoot, nil
}

func verifyWindowsHandle(canonicalRoot string, file *os.File) error {
	canonicalPath, err := finalWindowsHandlePath(file)
	if err != nil {
		return err
	}
	if !windowsPathWithin(canonicalRoot, canonicalPath) {
		return ErrOutsideRoot
	}
	return nil
}
