//go:build linux

package workspace

import "golang.org/x/sys/unix"

// renameExchangeAt atomically swaps two directory entries.  It is used only
// after both entries have been fully materialized; unlike a backup/remove
// sequence it never exposes a missing target and does not require pathname
// cleanup of either inode.
func renameExchangeAt(oldDirFD int, oldName string, newDirFD int, newName string) error {
	return unix.Renameat2(oldDirFD, oldName, newDirFD, newName, unix.RENAME_EXCHANGE)
}
