//go:build !windows

package workspace

import "golang.org/x/sys/unix"

func secureDeleteEmpty(root, path string, pin *PinnedRoot) error {
	parent, name, err := openMutationParent(root, path, false, pin)
	if err != nil {
		return err
	}
	defer parent.Close()
	stat, err := mutationStatAt(parent, name)
	if err != nil {
		return err
	}
	if mutationType(stat) == unix.S_IFLNK {
		return ErrSymlink
	}
	flags := 0
	if mutationIsDir(stat) {
		flags = unix.AT_REMOVEDIR
	} else if mutationType(stat) != unix.S_IFREG {
		return ErrNotRegular
	}
	return unix.Unlinkat(int(parent.Fd()), name, flags)
}
