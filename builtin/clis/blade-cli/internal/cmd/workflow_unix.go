//go:build !windows

package cmd

import (
	"os/exec"
	"syscall"
)

// 独立进程组:超时时连同子孙进程一起杀,避免中间 shell 死了、真正干活的进程还在改工作区。
func setProcessGroup(proc *exec.Cmd) {
	proc.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

func killProcessGroup(proc *exec.Cmd) {
	if proc.Process == nil {
		return
	}
	_ = syscall.Kill(-proc.Process.Pid, syscall.SIGKILL)
}
