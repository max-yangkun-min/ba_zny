//go:build darwin

package workspace

import (
	"unsafe"

	"golang.org/x/sys/unix"
)

// renameatx_np(RENAME_SWAP) atomically exchanges two names on macOS.  Keep
// the raw syscall here because older x/sys versions used by this module do not
// expose RenameatxNp or the RENAME_SWAP constant.
const renameSwap = 0x00000002

func renameExchangeAt(oldDirFD int, oldName string, newDirFD int, newName string) error {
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
		uintptr(renameSwap), 0,
	)
	if errno != 0 {
		return errno
	}
	return nil
}
