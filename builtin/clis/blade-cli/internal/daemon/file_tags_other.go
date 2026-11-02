//go:build !linux

package daemon

import "os"

func setOpenFileTags(*os.File, []string) error { return nil }
