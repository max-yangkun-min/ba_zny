//go:build darwin

package filestore

import (
	"os"
	"syscall"
)

func fileVersion(info os.FileInfo) string {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return fallbackVersion(info)
	}
	return itoa(stat.Ctimespec.Sec) + "." + itoa(stat.Ctimespec.Nsec) + "." + itoa(info.Size())
}

func modTime(info os.FileInfo) float64 {
	return float64(info.ModTime().UnixNano()) / 1e9
}
