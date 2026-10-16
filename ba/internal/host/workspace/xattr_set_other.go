//go:build !linux && !darwin && !freebsd && !netbsd && !windows

package workspace

import "os"

func setTagsOnFile(_ *os.File, _ []string) error { return nil }
