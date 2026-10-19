package sessionmcp

import (
	"errors"
	"fmt"
	"os"

	"golang.org/x/sys/unix"
)

// openConnectorFile normally uses O_NONBLOCK so a file replaced with a FIFO
// cannot stall a gateway worker. A newly published file on a shared mount may
// briefly return EAGAIN with that flag, even though a blocking read-only open
// succeeds immediately. Pin the inode with O_PATH before retrying without
// O_NONBLOCK; this also prevents a file-to-FIFO replacement between checking
// its type and opening it for reading.
func openConnectorFile(root *os.Root, name string) (*os.File, error) {
	file, err := root.OpenFile(name, os.O_RDONLY|unix.O_NONBLOCK|unix.O_NOFOLLOW, 0)
	if !errors.Is(err, unix.EAGAIN) {
		return file, err
	}
	return reopenConnectorFile(root, name)
}

func reopenConnectorFile(root *os.Root, name string) (*os.File, error) {
	pinned, err := root.OpenFile(name, unix.O_PATH|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	defer pinned.Close()
	before, err := pinned.Stat()
	if err != nil {
		return nil, err
	}
	if !before.Mode().IsRegular() && !before.IsDir() {
		return nil, domainError("连接器包只能包含普通文件和目录")
	}
	file, err := os.OpenFile(fmt.Sprintf("/proc/self/fd/%d", pinned.Fd()), os.O_RDONLY, 0)
	if err != nil {
		return nil, err
	}
	after, err := file.Stat()
	if err != nil || !os.SameFile(before, after) {
		file.Close()
		if err != nil {
			return nil, err
		}
		return nil, domainError("连接器文件在读取期间发生变化")
	}
	return file, nil
}
