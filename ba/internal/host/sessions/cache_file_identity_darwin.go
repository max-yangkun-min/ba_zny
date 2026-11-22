package sessions

import (
	"os"
	"syscall"
)

func cacheFileSystemIdentity(info os.FileInfo) (device, inode uint64, changed int64, ok bool) {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, 0, 0, false
	}
	return uint64(stat.Dev), stat.Ino, stat.Ctimespec.Nano(), true
}
