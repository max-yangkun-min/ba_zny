//go:build darwin

package workspace

import (
	"unsafe"

	"golang.org/x/sys/unix"
)

// renameatx_np(RENAME_EXCL) provides the same no-replace atomicity on macOS
// as Linux renameat2(RENAME_NOREPLACE). Keep the syscall here rather than
// falling back to a check-then-rename sequence.
const renameExcl = 0x00000004

func renameNoReplaceAt(oldDirFD int, oldName string, newDirFD int, newName string) error {
	oldPtr, err := unix.BytePtrFromString(oldName)
	if err != nil {
		return err
	}
	newPtr, err := unix.BytePtrFromString(newName)
	if err != nil {
		return err
	}
	//lint:ignore SA1019 Darwin atomic rename flags require renameatx_np; renameat cannot replace it.
	_, _, errno := unix.Syscall6(
		unix.SYS_RENAMEATX_NP,
		uintptr(oldDirFD), uintptr(unsafe.Pointer(oldPtr)),
		uintptr(newDirFD), uintptr(unsafe.Pointer(newPtr)),
		uintptr(renameExcl), 0,
	)
	if errno != 0 {
		return errno
	}
	return nil
}
