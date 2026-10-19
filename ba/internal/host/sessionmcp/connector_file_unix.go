//go:build !windows && !linux

package sessionmcp

import (
	"golang.org/x/sys/unix"
	"os"
)

// Nonblocking open keeps a file-to-FIFO race from blocking a gateway worker.
func openConnectorFile(root *os.Root, name string) (*os.File, error) {
	return root.OpenFile(name, os.O_RDONLY|unix.O_NONBLOCK|unix.O_NOFOLLOW, 0)
}
