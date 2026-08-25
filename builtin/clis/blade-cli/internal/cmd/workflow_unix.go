//go:build !windows && !linux

package cmd

import (
	"os/exec"
	"syscall"
)

// 独立进程组:超时时连同子孙进程一起杀,避免中间 shell 死了、真正干活的进程还在改工作区。
// 生产目标(linux 沙盒)在 workflow_linux.go 另加 Pdeathsig,兜住"CLI 被 SIGKILL 后
// 游离 shell 存活"的窗口;darwin 没有等价机制,本文件只用于本机开发/测试。
func setProcessGroup(proc *exec.Cmd) {
	proc.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

func killProcessGroup(proc *exec.Cmd) {
	if proc.Process == nil {
		return
	}
	_ = syscall.Kill(-proc.Process.Pid, syscall.SIGKILL)
}
