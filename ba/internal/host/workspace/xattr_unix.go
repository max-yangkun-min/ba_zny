//go:build linux || darwin || freebsd || netbsd

package workspace

import (
	"os"

	"golang.org/x/sys/unix"
)

func getXattr(file *os.File, name string) ([]byte, bool) {
	size, err := unix.Fgetxattr(int(file.Fd()), name, nil)
	if err != nil || size <= 0 || size > 64*1024 {
		return nil, false
	}
	data := make([]byte, size)
	n, err := unix.Fgetxattr(int(file.Fd()), name, data)
	if err != nil || n < 0 || n > len(data) {
		return nil, false
	}
	return data[:n], true
}
