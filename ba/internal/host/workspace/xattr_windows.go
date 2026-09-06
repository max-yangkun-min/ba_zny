//go:build windows

package workspace

import (
	"os"

	"golang.org/x/sys/windows"
)

func getXattr(_ *os.File, _ string) ([]byte, bool) { return nil, false }

// Windows has no portable xattr equivalent. Upload provenance is optional;
// keep the mutation successful just as the Python helper does when no xattr
// backend is available.
func setTagsOnFile(_ *os.File, _ []string) error { return nil }

// copyFileMetadata mirrors the metadata subset that Python's shutil.copy2
// copies: access/modify timestamps and the writable (read-only) mode bit.
// Creation time is intentionally left alone: copy2 does not copy birth time,
// and the workspace uses it as the display ordering key on Windows. Both
// handles are already opened relative to a trusted parent; never fall back to
// a pathname here.
func copyFileMetadata(source, destination *os.File) error {
	if source == nil || destination == nil {
		return os.ErrInvalid
	}
	var creation, access, write windows.Filetime
	if err := windows.GetFileTime(
		windows.Handle(source.Fd()), &creation, &access, &write,
	); err != nil {
		return err
	}
	if err := windows.SetFileTime(
		windows.Handle(destination.Fd()), nil, &access, &write,
	); err != nil {
		return err
	}
	info, err := source.Stat()
	if err != nil {
		return err
	}
	return destination.Chmod(info.Mode().Perm())
}
