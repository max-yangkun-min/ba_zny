//go:build linux

package filestore

import (
	"os"
	"syscall"
)

// fileVersion prefers the inode change time: a rewrite that keeps the same
// size and lands inside one mtime tick still moves ctime, so a model that read
// the file before the rewrite notices the change.
func fileVersion(info os.FileInfo) string {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return fallbackVersion(info)
	}
	return itoa(stat.Ctim.Sec) + "." + itoa(stat.Ctim.Nsec) + "." + itoa(info.Size())
}

func modTime(info os.FileInfo) float64 {
	return float64(info.ModTime().UnixNano()) / 1e9
}
