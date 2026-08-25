//go:build linux

package cmd

import (
	"os/exec"
	"syscall"
)

// 独立进程组 + 父死信号:超时时连同子孙一起杀;CLI 本身被外层取消路径 SIGKILL
// (docker 取消只杀外层 wrapper 的 PGID,而本 shell 已被 Setpgid 挪出该组)时,
// Pdeathsig 让内核在父进程死亡时直接 SIGKILL 这个 shell——没有它,CLI 死后
// 游离的 shell 会在工作流"已取消"之后继续改工作区。
func setProcessGroup(proc *exec.Cmd) {
	proc.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGKILL}
}

func killProcessGroup(proc *exec.Cmd) {
	if proc.Process == nil {
		return
	}
	_ = syscall.Kill(-proc.Process.Pid, syscall.SIGKILL)
}
