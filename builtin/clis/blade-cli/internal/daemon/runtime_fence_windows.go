//go:build windows

package daemon

import (
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

var runtimeMoveFileEx = kernel32.NewProc("MoveFileExW")

func commitRuntimeRecord(temporary, target string) error {
	source, err := syscall.UTF16PtrFromString(temporary)
	if err != nil {
		return err
	}
	destination, err := syscall.UTF16PtrFromString(target)
	if err != nil {
		return err
	}
	// MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH.
	ok, _, callErr := runtimeMoveFileEx.Call(uintptr(unsafe.Pointer(source)), uintptr(unsafe.Pointer(destination)), 0x1|0x8)
	if ok == 0 {
		return callErr
	}
	return nil
}

func normalizeRuntimeCanonicalPath(path string) string {
	upper := strings.ToUpper(path)
	if strings.HasPrefix(upper, `\\?\UNC\`) {
		return filepath.Clean(`\\` + path[8:])
	}
	if (strings.HasPrefix(path, `\\?\`) || strings.HasPrefix(path, `\\.\`)) && len(path) >= 7 && path[5] == ':' {
		path = path[4:]
	}
	return filepath.Clean(path)
}
