//go:build linux

package workspace

import "golang.org/x/sys/unix"

// renameNoReplaceAt is the only safe way to commit a rename when another
// process may create the destination after our initial lstat. Linux exposes
// the required atomic RENAME_NOREPLACE flag through renameat2.
func renameNoReplaceAt(oldDirFD int, oldName string, newDirFD int, newName string) error {
	return unix.Renameat2(oldDirFD, oldName, newDirFD, newName, unix.RENAME_NOREPLACE)
}
