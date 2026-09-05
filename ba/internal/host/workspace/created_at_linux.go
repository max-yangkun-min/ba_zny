//go:build linux

package workspace

import "os"

// Linux does not expose a portable birthtime through os.FileInfo. Python's
// fallback is st_mtime on this platform.
func fileCreatedAt(info os.FileInfo) float64 {
	created := info.ModTime().UnixNano()
	if created < 0 {
		return 0
	}
	return float64(created) / 1e9
}
