//go:build !windows

package workspace

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

// openDirectoryNoFollow walks path from root with descriptor-relative opens.
// Opening the final component with O_NOFOLLOW alone is insufficient: a
// symlink in a parent component would otherwise redirect the whole walk
// outside the session workspace.
func openDirectoryNoFollow(root, path string, pins ...*PinnedRoot) (*os.File, error) {
	var pin *PinnedRoot
	if len(pins) > 0 {
		pin = pins[0]
	}
	if pin == nil {
		var err error
		pin, err = pinUntrustedRoot(root)
		if err != nil {
			return nil, err
		}
		defer pin.Close()
	}
	if pin.file == nil {
		return nil, fs.ErrNotExist
	}
	rel, _, err := relativePinnedPath(pin, root, path)
	if err != nil {
		return nil, err
	}
	// Do not dup(2) the pinned descriptor here. Duplication shares the open
	// file description, including the directory enumeration offset; after one
	// request consumes it, a later request would observe EOF. Opening `.`
	// relative to the pinned descriptor creates an independent description
	// while retaining the descriptor as the trust anchor.
	fd, err := unix.Openat(int(pin.file.Fd()), ".",
		unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, mapDirectoryOpenError(err)
	}
	current := os.NewFile(uintptr(fd), filepath.Clean(pin.path))
	if rel == "." {
		return current, nil
	}
	// os.File.Readdir on older Go versions may stat each entry through the
	// name attached to the handle. Build that name from the pinned canonical
	// root as we walk; joining `canonicalPath` with each component would repeat
	// the complete target path (for example, `docs/docs`) and silently drop all
	// entries on DT_UNKNOWN filesystems.
	currentPath := filepath.Clean(pin.path)
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		if part == "" || part == "." || part == ".." {
			_ = current.Close()
			return nil, ErrOutsideRoot
		}
		if err := rejectSymlinkAt(int(current.Fd()), part); err != nil {
			_ = current.Close()
			return nil, mapDirectoryOpenError(err)
		}
		next, openErr := unix.Openat(int(current.Fd()), part,
			unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC|unix.O_NONBLOCK, 0)
		_ = current.Close()
		if openErr != nil {
			return nil, mapDirectoryOpenError(openErr)
		}
		currentPath = filepath.Join(currentPath, part)
		current = os.NewFile(uintptr(next), currentPath)
	}
	return current, nil
}

// relativePinnedPath maps a caller path to the canonical path captured with
// the root descriptor. The descriptor, rather than the root pathname, is the
// authority for all subsequent opens.
func relativePinnedPath(pin *PinnedRoot, root, path string) (string, string, error) {
	if pin == nil || pin.path == "" {
		return "", "", ErrSessionMissing
	}
	rootAbs, err := filepath.Abs(root)
	if err != nil {
		return "", "", err
	}
	pathAbs, err := filepath.Abs(path)
	if err != nil {
		return "", "", err
	}
	rootAbs = filepath.Clean(rootAbs)
	pathAbs = filepath.Clean(pathAbs)
	canonicalRoot := filepath.Clean(pin.path)
	canonicalPath := pathAbs
	rel, relErr := filepath.Rel(rootAbs, pathAbs)
	if relErr != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		// A trusted root may be a symlink. In that case callers normally pass
		// canonical paths, but accepting the original lexical path here keeps
		// the low-level helper useful to tests and legacy callers.
		rel, relErr = filepath.Rel(canonicalRoot, pathAbs)
		if relErr != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return "", "", ErrOutsideRoot
		}
		canonicalPath = pathAbs
	} else {
		canonicalPath = filepath.Join(canonicalRoot, rel)
	}
	if rel == "" {
		rel = "."
	}
	if !within(canonicalPath, canonicalRoot) {
		return "", "", ErrOutsideRoot
	}
	return filepath.Clean(rel), filepath.Clean(canonicalPath), nil
}

func mapDirectoryOpenError(err error) error {
	switch {
	case errors.Is(err, unix.ELOOP):
		return ErrSymlink
	case errors.Is(err, unix.ENOTDIR):
		return ErrNotDirectory
	default:
		return err
	}
}

// Some Unix kernels report ENOTDIR (rather than ELOOP) when O_NOFOLLOW is
// combined with O_DIRECTORY for a symlink to a directory. Inspecting the
// directory entry first lets callers preserve the security-relevant error.
func rejectSymlinkAt(dirfd int, name string) error {
	var stat unix.Stat_t
	if err := unix.Fstatat(dirfd, name, &stat, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		return err
	}
	if stat.Mode&unix.S_IFMT == unix.S_IFLNK {
		return ErrSymlink
	}
	return nil
}

// readDirectoryInfos reads names from the directory descriptor and obtains
// each entry's metadata with Fstatat. Do not use os.File.Readdir here: when a
// filesystem reports DT_UNKNOWN, Go falls back to lstat(parent.Name()/name).
// A pinned directory may have been renamed and replaced at that pathname, so
// that fallback would inspect the replacement tree rather than this handle.
func readDirectoryInfos(directory *os.File) ([]os.FileInfo, error) {
	names, err := directory.Readdirnames(-1)
	if err != nil {
		return nil, err
	}
	infos := make([]os.FileInfo, 0, len(names))
	for _, name := range names {
		var stat unix.Stat_t
		if err := unix.Fstatat(int(directory.Fd()), name, &stat, unix.AT_SYMLINK_NOFOLLOW); err != nil {
			// A concurrent removal between getdents and Fstatat is the same
			// best-effort omission as os.File.Readdir's native implementation.
			if errors.Is(err, unix.ENOENT) {
				continue
			}
			return nil, err
		}
		infos = append(infos, newDescriptorFileInfo(name, stat))
	}
	return infos, nil
}

type descriptorFileInfo struct {
	name    string
	size    int64
	mode    os.FileMode
	modTime time.Time
	sys     any
}

func (i descriptorFileInfo) Name() string       { return i.name }
func (i descriptorFileInfo) Size() int64        { return i.size }
func (i descriptorFileInfo) Mode() os.FileMode  { return i.mode }
func (i descriptorFileInfo) ModTime() time.Time { return i.modTime }
func (i descriptorFileInfo) IsDir() bool        { return i.mode.IsDir() }
func (i descriptorFileInfo) Sys() any           { return i.sys }

func newDescriptorFileInfo(name string, stat unix.Stat_t) os.FileInfo {
	return descriptorFileInfo{
		name:    name,
		size:    stat.Size,
		mode:    descriptorFileMode(uint32(stat.Mode)),
		modTime: time.Unix(int64(stat.Mtim.Sec), int64(stat.Mtim.Nsec)),
		sys:     &stat,
	}
}

func descriptorFileMode(raw uint32) os.FileMode {
	mode := os.FileMode(raw & 0o777)
	if raw&unix.S_ISUID != 0 {
		mode |= os.ModeSetuid
	}
	if raw&unix.S_ISGID != 0 {
		mode |= os.ModeSetgid
	}
	if raw&unix.S_ISVTX != 0 {
		mode |= os.ModeSticky
	}
	switch raw & uint32(unix.S_IFMT) {
	case uint32(unix.S_IFDIR):
		mode |= os.ModeDir
	case uint32(unix.S_IFLNK):
		mode |= os.ModeSymlink
	case uint32(unix.S_IFIFO):
		mode |= os.ModeNamedPipe
	case uint32(unix.S_IFSOCK):
		mode |= os.ModeSocket
	case uint32(unix.S_IFCHR):
		mode |= os.ModeDevice | os.ModeCharDevice
	case uint32(unix.S_IFBLK):
		mode |= os.ModeDevice
	}
	return mode
}
