//go:build freebsd || netbsd

package workspace

import (
	"errors"
	"fmt"

	"golang.org/x/sys/unix"
)

// FreeBSD stores the xattr namespace separately and Flistxattr returns raw
// names (for example, "comment" instead of "user.comment"). List each
// namespace independently and restore the Linux-compatible prefix expected by
// Fgetxattr/Fsetxattr.
func platformListXattrNames(fd, maxSize int) ([]string, error) {
	type namespace struct {
		id     int
		prefix string
	}
	namespaces := [...]namespace{
		{id: unix.EXTATTR_NAMESPACE_USER, prefix: "user."},
		{id: unix.EXTATTR_NAMESPACE_SYSTEM, prefix: "system."},
	}
	var names []string
	total := 0
	for _, ns := range namespaces {
		size, err := unix.FlistxattrNS(fd, ns.id, nil)
		if err != nil {
			if isOptionalXattrError(err) || errors.Is(err, unix.EINVAL) {
				continue
			}
			return nil, err
		}
		if size <= 0 {
			continue
		}
		if total+size > maxSize {
			return nil, fmt.Errorf("extended attribute list exceeds %d bytes", maxSize)
		}
		buffer := make([]byte, size)
		got, err := unix.FlistxattrNS(fd, ns.id, buffer)
		if errors.Is(err, unix.ERANGE) {
			// The namespace changed between size queries. Refuse a partial list;
			// the caller can retry the enclosing operation if needed.
			return nil, fmt.Errorf("extended attribute list changed while reading")
		}
		if err != nil {
			if isOptionalXattrError(err) || errors.Is(err, unix.EINVAL) {
				continue
			}
			return nil, err
		}
		if got < 0 || got > len(buffer) {
			return nil, fmt.Errorf("invalid extended attribute list length %d", got)
		}
		for pos := 0; pos < got; {
			nameLen := int(buffer[pos])
			pos++
			if nameLen > got-pos {
				return nil, fmt.Errorf("invalid extended attribute name length %d", nameLen)
			}
			if nameLen != 0 {
				names = append(names, ns.prefix+string(buffer[pos:pos+nameLen]))
			}
			pos += nameLen
		}
		total += got
	}
	return names, nil
}
