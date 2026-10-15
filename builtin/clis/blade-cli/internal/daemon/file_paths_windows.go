//go:build windows

package daemon

import (
	"path/filepath"
	"strings"
)

func normalizeCanonicalPath(path string) string {
	upper := strings.ToUpper(path)
	if strings.HasPrefix(upper, `\\?\UNC\`) {
		return filepath.Clean(`\\` + path[8:])
	}
	if (strings.HasPrefix(path, `\\?\`) || strings.HasPrefix(path, `\\.\`)) && len(path) >= 7 && path[5] == ':' {
		path = path[4:]
	}
	return filepath.Clean(path)
}
