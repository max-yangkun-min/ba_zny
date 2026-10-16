//go:build !windows

package workspace

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

const (
	maxPinnedSymlinkDepth = 40
	maxPinnedPathParts    = 4096
	maxPinnedLinkBytes    = 1 << 20
)

func resolvePinnedReadTarget(pin *PinnedRoot, root, path string) (string, error) {
	return resolvePinnedTarget(pin, root, path, true)
}

func resolvePinnedArchiveDirectory(pin *PinnedRoot, root, path string) (string, error) {
	return resolvePinnedTarget(pin, root, path, false)
}

func resolvePinnedTarget(pin *PinnedRoot, root, path string, followFinal bool) (string, error) {
	rel, lexicalPath, err := relativePinnedPath(pin, root, path)
	if err != nil {
		return "", err
	}
	if pin == nil || pin.file == nil {
		return lexicalPath, nil
	}
	parts, err := pinnedRelativeParts(rel)
	if err != nil {
		return "", err
	}
	queue := make([]pinnedQueuePart, 0, len(parts))
	for _, part := range parts {
		queue = append(queue, pinnedQueuePart{name: part})
	}

	rootDir, err := openIndependentPinnedDirectory(pin.file, pin.path)
	if err != nil {
		return "", err
	}
	dirs := []*os.File{rootDir}
	logical := make([]string, 0, len(queue))
	defer func() {
		for _, dir := range dirs {
			_ = dir.Close()
		}
	}()

	linkDepth := 0
	for len(queue) > 0 {
		if len(queue)+len(logical) > maxPinnedPathParts {
			return "", ErrSymlink
		}
		part := queue[0]
		queue = queue[1:]
		name := part.name
		switch name {
		case "", ".":
			continue
		case "..":
			if len(logical) == 0 || len(dirs) <= 1 {
				return "", ErrSymlink
			}
			last := dirs[len(dirs)-1]
			dirs = dirs[:len(dirs)-1]
			_ = last.Close()
			logical = logical[:len(logical)-1]
			continue
		}
		if strings.IndexByte(name, 0) >= 0 {
			return "", ErrOutsideRoot
		}

		current := dirs[len(dirs)-1]
		var stat unix.Stat_t
		statErr := unix.Fstatat(int(current.Fd()), name, &stat, unix.AT_SYMLINK_NOFOLLOW)
		if statErr != nil {
			if errors.Is(statErr, unix.ENOENT) {
				if part.fromSymlink {
					return "", errDanglingSymlink
				}
				return pinnedResultPath(pin.path, logical, append([]string{name}, pinnedQueueNames(queue)...))
			}
			return "", mapPinnedWalkError(statErr)
		}

		if stat.Mode&unix.S_IFMT == unix.S_IFLNK {
			if !followFinal && len(queue) == 0 {
				return "", ErrSymlink
			}
			target, readErr := readPinnedLink(int(current.Fd()), name)
			if readErr != nil {
				return "", mapPinnedWalkError(readErr)
			}
			targetParts, absolute, parseErr := pinnedLinkParts(target, pin.path)
			if parseErr != nil {
				return "", parseErr
			}
			linkDepth++
			if linkDepth > maxPinnedSymlinkDepth {
				return "", ErrSymlink
			}
			if absolute {
				for len(dirs) > 1 {
					last := dirs[len(dirs)-1]
					dirs = dirs[:len(dirs)-1]
					_ = last.Close()
				}
				logical = logical[:0]
			}
			prefixed := make([]pinnedQueuePart, 0, len(targetParts)+len(queue))
			for _, targetPart := range targetParts {
				prefixed = append(prefixed, pinnedQueuePart{name: targetPart, fromSymlink: true})
			}
			queue = append(prefixed, queue...)
			continue
		}
		if len(queue) > 0 {
			if stat.Mode&unix.S_IFMT != unix.S_IFDIR {
				return pinnedResultPath(pin.path, logical, append([]string{name}, pinnedQueueNames(queue)...))
			}
			fd, openErr := unix.Openat(int(current.Fd()), name,
				unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC|unix.O_NONBLOCK, 0)
			if openErr != nil {
				return "", mapPinnedWalkError(openErr)
			}
			logical = append(logical, name)
			dirs = append(dirs, os.NewFile(uintptr(fd), pinnedResultPathUnchecked(pin.path, logical)))
			continue
		}
		return pinnedResultPath(pin.path, append(logical, name), nil)
	}
	return pinnedResultPath(pin.path, logical, nil)
}

type pinnedQueuePart struct {
	name        string
	fromSymlink bool
}

func pinnedQueueNames(queue []pinnedQueuePart) []string {
	names := make([]string, 0, len(queue))
	for _, part := range queue {
		names = append(names, part.name)
	}
	return names
}

func pinnedRelativeParts(rel string) ([]string, error) {
	if rel == "" || rel == "." {
		return nil, nil
	}
	clean := filepath.Clean(rel)
	parts := strings.Split(clean, string(filepath.Separator))
	if len(parts) > maxPinnedPathParts {
		return nil, ErrSymlink
	}
	result := make([]string, 0, len(parts))
	for _, part := range parts {
		switch part {
		case "", ".":
			continue
		case "..":
			return nil, ErrOutsideRoot
		default:
			if strings.IndexByte(part, 0) >= 0 {
				return nil, ErrOutsideRoot
			}
			result = append(result, part)
		}
	}
	return result, nil
}

func pinnedLinkParts(target, canonicalRoot string) ([]string, bool, error) {
	if target == "" || len(target) > maxPinnedLinkBytes || strings.IndexByte(target, 0) >= 0 {
		return nil, false, ErrSymlink
	}
	absolute := filepath.IsAbs(target)
	if absolute {
		cleanTarget := filepath.Clean(target)
		rel, err := filepath.Rel(filepath.Clean(canonicalRoot), cleanTarget)
		if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return nil, false, ErrSymlink
		}
		if rel == "." {
			return nil, true, nil
		}
		parts, err := pinnedRelativeParts(rel)
		return parts, true, err
	}
	parts := strings.Split(target, string(filepath.Separator))
	if len(parts) > maxPinnedPathParts {
		return nil, false, ErrSymlink
	}
	result := make([]string, 0, len(parts))
	for _, part := range parts {
		switch part {
		case "", ".":
			continue
		case "..":
			result = append(result, part)
		default:
			if strings.IndexByte(part, 0) >= 0 {
				return nil, false, ErrSymlink
			}
			result = append(result, part)
		}
	}
	return result, false, nil
}

func readPinnedLink(dirfd int, name string) (string, error) {
	for size := 256; size <= maxPinnedLinkBytes; size *= 2 {
		buf := make([]byte, size)
		n, err := unix.Readlinkat(dirfd, name, buf)
		if err != nil {
			return "", err
		}
		if n < len(buf) {
			return string(buf[:n]), nil
		}
	}
	return "", ErrSymlink
}

func pinnedResultPath(root string, logical, tail []string) (string, error) {
	parts := append([]string(nil), logical...)
	for _, part := range tail {
		switch part {
		case "", ".":
			continue
		case "..":
			if len(parts) == 0 {
				return "", ErrSymlink
			}
			parts = parts[:len(parts)-1]
		default:
			if strings.IndexByte(part, 0) >= 0 {
				return "", ErrOutsideRoot
			}
			parts = append(parts, part)
		}
		if len(parts) > maxPinnedPathParts {
			return "", ErrSymlink
		}
	}
	return pinnedResultPathUnchecked(root, parts), nil
}

func pinnedResultPathUnchecked(root string, parts []string) string {
	joined := make([]string, 0, len(parts)+1)
	joined = append(joined, filepath.Clean(root))
	joined = append(joined, parts...)
	return filepath.Clean(filepath.Join(joined...))
}

func mapPinnedWalkError(err error) error {
	switch {
	case errors.Is(err, unix.ELOOP):
		return ErrSymlink
	case errors.Is(err, unix.ENOTDIR):
		return ErrNotDirectory
	default:
		return err
	}
}

func openIndependentPinnedDirectory(file *os.File, name string) (*os.File, error) {
	if file == nil {
		return nil, fs.ErrNotExist
	}
	fd, err := unix.Openat(int(file.Fd()), ".",
		unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, mapPinnedWalkError(err)
	}
	return os.NewFile(uintptr(fd), name), nil
}

func pinSessionLocalRoot(parent *PinnedRoot) (*PinnedRoot, error) {
	if parent == nil || parent.path == "" {
		return nil, ErrSessionMissing
	}
	path := filepath.Join(parent.path, ".root")
	if parent.file == nil {
		return &PinnedRoot{path: path, source: path}, nil
	}
	if err := rejectSymlinkAt(int(parent.file.Fd()), ".root"); err != nil {
		if errors.Is(err, unix.ENOENT) {
			if ensureErr := secureEnsureDirectory(parent.path, path, parent); ensureErr != nil {
				return nil, ensureErr
			}
		} else if errors.Is(err, ErrSymlink) {
			return nil, ErrSymlink
		} else {
			return nil, mapPinnedWalkError(err)
		}
	}
	fd, err := unix.Openat(int(parent.file.Fd()), ".root",
		unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, mapPinnedWalkError(err)
	}
	return &PinnedRoot{path: path, source: path, file: os.NewFile(uintptr(fd), path)}, nil
}
