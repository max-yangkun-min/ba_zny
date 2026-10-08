//go:build !windows

package cmd

import "syscall"

func processGroupAliveForTest(pid int) bool {
	return syscall.Kill(-pid, 0) == nil
}
