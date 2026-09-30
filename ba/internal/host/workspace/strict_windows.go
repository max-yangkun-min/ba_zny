//go:build windows

package workspace

func secureDeleteEmpty(root, path string, pin *PinnedRoot) error {
	parent, name, err := openMutationParent(root, path, false, pin)
	if err != nil {
		return err
	}
	defer parent.Close()
	file, info, err := openMutationEntry(parent, name, false)
	if err != nil {
		return err
	}
	defer file.Close()
	reparse, err := isWindowsReparseHandle(file)
	if err != nil {
		return err
	}
	if reparse {
		return ErrSymlink
	}
	if !info.IsDir() && !info.Mode().IsRegular() {
		return ErrNotRegular
	}
	return markWindowsDelete(file)
}
