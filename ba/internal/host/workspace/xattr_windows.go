//go:build windows

package workspace

import "os"

func getXattr(_ *os.File, _ string) ([]byte, bool) { return nil, false }
