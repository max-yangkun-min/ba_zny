//go:build !linux && !darwin && !freebsd && !netbsd && !windows

package workspace

import "os"

// Extended attributes are optional metadata. Platforms without a stable
// descriptor xattr API simply report no tags, matching unsupported filesystems.
func getXattr(_ *os.File, _ string) ([]byte, bool) { return nil, false }

func copyXattrs(_ *os.File, _ *os.File) error { return nil }

func copyFileMetadata(_ *os.File, _ *os.File) error { return nil }
