//go:build darwin

package workspace

import (
	"errors"

	"golang.org/x/sys/unix"
)

func isMissingXattrError(err error) bool {
	return errors.Is(err, unix.ENOATTR) || errors.Is(err, unix.ENODATA)
}

func platformListXattrNames(fd, maxSize int) ([]string, error) {
	return listXattrNamesWithLister(fd, maxSize, unix.Flistxattr)
}
