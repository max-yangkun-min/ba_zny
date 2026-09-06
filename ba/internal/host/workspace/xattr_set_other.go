//go:build !linux && !darwin && !freebsd && !netbsd && !windows

package workspace

import "os"

// Platforms without a stable descriptor xattr API keep upload metadata as a
// best-effort no-op, matching the Python implementation's unsupported-FS
// behavior.
func setTagsOnFile(_ *os.File, _ []string) error { return nil }
