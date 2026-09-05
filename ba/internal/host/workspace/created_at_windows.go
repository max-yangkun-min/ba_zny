//go:build windows

package workspace

import (
	"os"
	"syscall"
)

func fileCreatedAt(info os.FileInfo) float64 {
	if stat, ok := info.Sys().(*syscall.Win32FileAttributeData); ok {
		return float64(stat.CreationTime.Nanoseconds()) / 1e9
	}
	created := info.ModTime().UnixNano()
	if created < 0 {
		return 0
	}
	return float64(created) / 1e9
}
