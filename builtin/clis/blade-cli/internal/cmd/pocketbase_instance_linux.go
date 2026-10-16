//go:build linux

package cmd

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"syscall"
)

func pidAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	return syscall.Kill(pid, 0) == nil
}

func pbProcIsOurs(pid, port int, projectDir string) bool {
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", pid))
	if err != nil {
		return false
	}
	cmdline := strings.ReplaceAll(string(raw), "\x00", " ")
	if !strings.Contains(cmdline, "pocketbase") ||
		!strings.Contains(cmdline, fmt.Sprintf("--http=127.0.0.1:%d", port)) {
		return false
	}
	cwd, err := os.Readlink(fmt.Sprintf("/proc/%d/cwd", pid))
	if err != nil {
		return false
	}
	cwdInfo, err := os.Stat(cwd)
	if err != nil {
		return false
	}
	projectInfo, err := os.Stat(projectDir)
	return err == nil && os.SameFile(cwdInfo, projectInfo)
}

func configurePBServeCommand(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
}

func acquirePBFileLock(lock *os.File) error {
	return syscall.Flock(int(lock.Fd()), syscall.LOCK_EX)
}

func releasePBFileLock(lock *os.File) {
	_ = syscall.Flock(int(lock.Fd()), syscall.LOCK_UN)
}

func signalPBProcess(pid int, force bool) {
	signal := syscall.SIGTERM
	if force {
		signal = syscall.SIGKILL
	}
	if syscall.Kill(-pid, signal) != nil {
		_ = syscall.Kill(pid, signal)
	}
}
