//go:build windows

package cmd

import "os/exec"

// Windows daemon 不在支持范围(设计 §3.6):沙盒与 macOS daemon 都是 POSIX。
// 这里只保证能编译;真跑到这里会以普通子进程方式执行,没有进程组语义。
func setProcessGroup(proc *exec.Cmd) {}

func killProcessGroup(proc *exec.Cmd) {
	if proc.Process != nil {
		_ = proc.Process.Kill()
	}
}
