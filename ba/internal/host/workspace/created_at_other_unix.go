//go:build aix || dragonfly || freebsd || illumos || netbsd || openbsd || solaris

package workspace

import "os"

func fileCreatedAt(info os.FileInfo) float64 {
	created := info.ModTime().UnixNano()
	if created < 0 {
		return 0
	}
	return float64(created) / 1e9
}
