package daemon

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

func canonicalFilePath(path string) (string, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	var tail []string
	current := absolute
	links := 0
	for {
		resolved, err := filepath.EvalSymlinks(current)
		if err == nil {
			for i := len(tail) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, tail[i])
			}
			return normalizeCanonicalPath(resolved), nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
		// A dangling link still names the mutation target. Resolve it before
		// appending missing components, just as for an existing file or parent.
		info, inspectErr := os.Lstat(current)
		if inspectErr != nil && !errors.Is(inspectErr, os.ErrNotExist) {
			return "", inspectErr
		}
		if inspectErr == nil && info.Mode()&os.ModeSymlink != 0 {
			links++
			if links > 255 {
				return "", errors.New("too many symlinks")
			}
			target, readErr := os.Readlink(current)
			if readErr != nil {
				return "", readErr
			}
			if !filepath.IsAbs(target) {
				parent, _ := filepath.Split(current)
				target = parent + target
			}
			current = target
			continue
		}
		// Split without cleaning: a link target such as dir-link/../SKILL.md
		// must resolve dir-link before interpreting its parent component.
		parent, name := filepath.Split(current)
		for len(parent) > len(filepath.VolumeName(parent))+1 && os.IsPathSeparator(parent[len(parent)-1]) {
			parent = parent[:len(parent)-1]
		}
		if parent == "" || parent == current {
			return "", err
		}
		tail = append(tail, name)
		current = parent
	}
}

func writeExclusiveFile(path string, source io.Reader, size int64, mode os.FileMode) (bool, error) {
	file, err := os.CreateTemp(filepath.Dir(path), ".blade-asset-")
	if err != nil {
		return false, err
	}
	defer os.Remove(file.Name())
	if err = file.Chmod(mode); err == nil {
		_, err = io.CopyN(file, source, size)
	}
	if err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		return false, err
	}
	if closeErr != nil {
		return false, closeErr
	}
	if err = os.Link(file.Name(), path); errors.Is(err, os.ErrExist) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("publish runtime file: %w", err)
	}
	return true, nil
}

func writeExclusiveFileRoot(root *os.Root, path string, source io.Reader, size int64, mode os.FileMode) (bool, error) {
	file, err := root.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			return false, nil
		}
		return false, err
	}
	if err = file.Chmod(mode); err == nil {
		_, err = io.CopyN(file, source, size)
	}
	if err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		return false, err
	}
	if closeErr != nil {
		return false, closeErr
	}
	return true, nil
}
