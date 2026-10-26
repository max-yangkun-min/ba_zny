//go:build windows

package daemon

import "syscall"

const _PROCESS_QUERY_LIMITED_INFORMATION = 0x1000

func processAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	h, err := syscall.OpenProcess(_PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return false
	}
	defer syscall.CloseHandle(h)
	// An exited process remains openable while another handle still owns it.
	var exitCode uint32
	return syscall.GetExitCodeProcess(h, &exitCode) == nil && exitCode == 259 // STILL_ACTIVE
}
