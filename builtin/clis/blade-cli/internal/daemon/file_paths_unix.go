//go:build !windows

package daemon

import (
	"path/filepath"
)

func normalizeCanonicalPath(path string) string { return filepath.Clean(path) }
