//go:build !linux && !darwin && !freebsd && !netbsd && !windows

package workspace

import "os"

func getXattr(_ *os.File, _ string) ([]byte, bool) { return nil, false }

func copyXattrs(_ *os.File, _ *os.File) error { return nil }

func copyFileMetadata(_ *os.File, _ *os.File) error { return nil }
