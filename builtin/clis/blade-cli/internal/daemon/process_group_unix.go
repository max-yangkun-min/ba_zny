//go:build !windows

package daemon

import (
	"os/exec"
	"syscall"
)

type processGroupHandle struct{}

func configureCommandProcessGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

func retainCommandProcessGroup(_ *exec.Cmd) processGroupHandle {
	return processGroupHandle{}
}

func resumeCommandProcess(_ *exec.Cmd) error {
	return nil
}

func signalCommandProcessGroup(
	cmd *exec.Cmd,
	_ processGroupHandle,
	force bool,
) error {
	if cmd.Process == nil {
		return nil
	}
	signal := syscall.SIGTERM
	if force {
		signal = syscall.SIGKILL
	}
	return syscall.Kill(-cmd.Process.Pid, signal)
}

func closeCommandProcessGroup(_ processGroupHandle) {}
