//go:build linux

package workspace

import "golang.org/x/sys/unix"

func renameExchangeAt(oldDirFD int, oldName string, newDirFD int, newName string) error {
	return unix.Renameat2(oldDirFD, oldName, newDirFD, newName, unix.RENAME_EXCHANGE)
}
