//go:build darwin

package workspace

import (
	"os"
	"syscall"

	"golang.org/x/sys/unix"
)

func fileCreatedAt(info os.FileInfo) float64 {
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		sec := stat.Birthtimespec.Sec
		nsec := stat.Birthtimespec.Nsec
		if sec > 0 || nsec > 0 {
			return float64(sec) + float64(nsec)/1e9
		}
	}
	// Descriptor-relative directory enumeration stores x/sys/unix.Stat_t in
	// FileInfo.Sys().  Keep birthtime ordering for those entries as well as
	// for the standard-library stat type used by os.File.Readdir.
	if stat, ok := info.Sys().(*unix.Stat_t); ok {
		sec := stat.Btim.Sec
		nsec := stat.Btim.Nsec
		if sec > 0 || nsec > 0 {
			return float64(sec) + float64(nsec)/1e9
		}
	}
	created := info.ModTime().UnixNano()
	if created < 0 {
		return 0
	}
	return float64(created) / 1e9
}
