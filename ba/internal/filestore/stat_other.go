//go:build windows

package filestore

import "os"

// Windows has no ctime projection in Stat_t; modification time plus size is the
// available version.
func fileVersion(info os.FileInfo) string { return fallbackVersion(info) }

func modTime(info os.FileInfo) float64 { return float64(info.ModTime().UnixNano()) / 1e9 }
