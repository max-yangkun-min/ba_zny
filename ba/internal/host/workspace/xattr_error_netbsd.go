//go:build netbsd

package workspace

import (
	"errors"

	"golang.org/x/sys/unix"
)

func isMissingXattrError(err error) bool {
	return errors.Is(err, unix.ENOATTR) || errors.Is(err, unix.ENODATA)
}
