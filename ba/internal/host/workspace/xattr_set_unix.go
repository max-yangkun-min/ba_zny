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

const (
	maxXattrValueSize = 1024 * 1024
	maxXattrListSize  = 1024 * 1024
)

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
	if err := copyXattrs(source, destination); err != nil {
		return err
	}
	if err := unix.Fchmod(int(destination.Fd()), unixModeFromFileMode(info.Mode())); err != nil {
		return err
	}
	return nil
}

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
