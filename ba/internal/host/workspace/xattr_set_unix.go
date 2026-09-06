//go:build linux || darwin || freebsd || netbsd

package workspace

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"

	"golang.org/x/sys/unix"
)

const fileTagXattr = "user.blade_agent.tags"

// Keep metadata reads bounded. Common Unix filesystems cap individual xattrs
// below this limit; the list itself is not bounded by the kernel, so reject an
// unexpectedly large list rather than silently dropping attributes or
// allocating unbounded data.
const (
	maxXattrValueSize = 1024 * 1024
	maxXattrListSize  = 1024 * 1024
)

// setTagsOnFile mirrors host.file_tags.set_file_tags: tags are normalized and
// encoded once, then written through the already-open descriptor.  Xattrs are
// optional metadata, so unsupported/permission errors are treated as a
// best-effort no-op; unexpected errors remain visible to the caller.
func setTagsOnFile(file *os.File, tags []string) error {
	normalized := normalizeTags(tags)
	if len(normalized) == 0 {
		return nil
	}
	payload, err := json.Marshal(normalized)
	if err != nil {
		return err
	}
	for _, name := range []string{fileTagXattr, "com.blade-agent.tags"} {
		err = unix.Fsetxattr(int(file.Fd()), name, payload, 0)
		if err == nil {
			return nil
		}
		if !isOptionalXattrError(err) {
			return err
		}
	}
	return nil
}

// copyFileMetadata keeps copied entries observably equivalent to Python's
// shutil.copy2/copytree implementation. The destination is already open, so
// timestamps are applied through its descriptor; upload tags are optional and
// remain best-effort on filesystems without xattr support.
func copyFileMetadata(source, destination *os.File) error {
	if source == nil || destination == nil {
		return os.ErrInvalid
	}
	info, err := source.Stat()
	if err != nil {
		return err
	}
	var sourceStat unix.Stat_t
	if err := unix.Fstat(int(source.Fd()), &sourceStat); err != nil {
		return err
	}
	when := []unix.Timeval{
		unix.NsecToTimeval(unix.TimespecToNsec(sourceStat.Atim)),
		unix.NsecToTimeval(unix.TimespecToNsec(sourceStat.Mtim)),
	}
	if err := unix.Futimes(int(destination.Fd()), when); err != nil {
		return err
	}
	// copystat copies xattrs before chmod: setting an attribute on a read-only
	// destination can fail with EACCES even when the open descriptor is valid.
	if err := copyXattrs(source, destination); err != nil {
		return err
	}
	// shutil.copy2/copystat preserves the complete permission mask, including
	// setuid/setgid and sticky bits. os.FileMode stores those three flags in
	// high bits rather than in the low Unix mode word, so translate them before
	// the descriptor-relative fchmod instead of masking the FileMode directly.
	if err := unix.Fchmod(int(destination.Fd()), unixModeFromFileMode(info.Mode())); err != nil {
		return err
	}
	return nil
}

// copyXattrs mirrors shutil._copyxattr while staying descriptor-relative.
// Unsupported/permission failures are optional metadata failures; unexpected
// errors remain visible to the caller instead of silently losing data.
func copyXattrs(source, destination *os.File) error {
	names, err := listXattrNames(source)
	if err != nil {
		return err
	}
	for _, name := range names {
		value, err := readXattrValue(source, name)
		if err != nil {
			if isOptionalXattrError(err) {
				continue
			}
			return err
		}
		if err := unix.Fsetxattr(int(destination.Fd()), name, value, 0); err != nil {
			if isOptionalXattrError(err) {
				continue
			}
			return err
		}
	}
	return nil
}

func listXattrNames(file *os.File) ([]string, error) {
	if file == nil {
		return nil, os.ErrInvalid
	}
	return platformListXattrNames(int(file.Fd()), maxXattrListSize)
}

func listXattrNamesWithLister(fd, maxSize int, lister func(int, []byte) (int, error)) ([]string, error) {
	for attempt := 0; attempt < 3; attempt++ {
		size, err := lister(fd, nil)
		if err != nil {
			if isOptionalXattrError(err) || errors.Is(err, unix.EINVAL) {
				return nil, nil
			}
			return nil, err
		}
		if size <= 0 {
			return nil, nil
		}
		if size > maxSize {
			return nil, fmt.Errorf("extended attribute list exceeds %d bytes", maxSize)
		}
		buffer := make([]byte, size)
		got, err := lister(fd, buffer)
		if errors.Is(err, unix.ERANGE) {
			continue
		}
		if err != nil {
			if isOptionalXattrError(err) || errors.Is(err, unix.EINVAL) {
				return nil, nil
			}
			return nil, err
		}
		if got < 0 || got > len(buffer) {
			return nil, fmt.Errorf("invalid extended attribute list length %d", got)
		}
		parts := bytes.Split(buffer[:got], []byte{0})
		names := make([]string, 0, len(parts))
		for _, part := range parts {
			if len(part) != 0 {
				names = append(names, string(part))
			}
		}
		return names, nil
	}
	return nil, fmt.Errorf("extended attribute list changed while reading")
}

func readXattrValue(file *os.File, name string) ([]byte, error) {
	size, err := unix.Fgetxattr(int(file.Fd()), name, nil)
	if err != nil {
		return nil, err
	}
	if size < 0 || size > maxXattrValueSize {
		return nil, fmt.Errorf("extended attribute %q exceeds %d bytes", name, maxXattrValueSize)
	}
	value := make([]byte, size)
	for attempt := 0; attempt < 3; attempt++ {
		got, err := unix.Fgetxattr(int(file.Fd()), name, value)
		if errors.Is(err, unix.ERANGE) {
			size, err = unix.Fgetxattr(int(file.Fd()), name, nil)
			if err != nil {
				return nil, err
			}
			if size < 0 || size > maxXattrValueSize {
				return nil, fmt.Errorf("extended attribute %q exceeds %d bytes", name, maxXattrValueSize)
			}
			value = make([]byte, size)
			continue
		}
		if err != nil {
			return nil, err
		}
		if got < 0 || got > len(value) {
			return nil, fmt.Errorf("invalid extended attribute %q length %d", name, got)
		}
		return value[:got], nil
	}
	return nil, fmt.Errorf("extended attribute %q changed while reading", name)
}

// unixModeFromFileMode converts Go's portable FileMode representation back to
// the low Unix mode word expected by fchmod.  The ordinary permission bits are
// kept by Perm; the special bits need an explicit mapping because
// os.ModeSetuid/os.ModeSetgid/os.ModeSticky live outside that low word.
func unixModeFromFileMode(mode os.FileMode) uint32 {
	permissions := uint32(mode.Perm())
	if mode&os.ModeSetuid != 0 {
		permissions |= uint32(unix.S_ISUID)
	}
	if mode&os.ModeSetgid != 0 {
		permissions |= uint32(unix.S_ISGID)
	}
	if mode&os.ModeSticky != 0 {
		permissions |= uint32(unix.S_ISVTX)
	}
	return permissions
}

func isOptionalXattrError(err error) bool {
	return errors.Is(err, unix.EACCES) || errors.Is(err, unix.EPERM) ||
		errors.Is(err, unix.ENOENT) || errors.Is(err, unix.ENOTSUP) ||
		errors.Is(err, unix.EOPNOTSUPP) || errors.Is(err, unix.EROFS) ||
		isMissingXattrError(err) || errors.Is(err, unix.EINVAL) ||
		errors.Is(err, fs.ErrPermission)
}
