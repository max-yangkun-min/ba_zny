//go:build !windows

package daemon

import "os/exec"

// hideConsole 在 POSIX 上是空操作。
//
// 这里保留同名同签名的用意是让调用点不必关心平台：Windows 需要抑制控制台窗口
// 分配，POSIX 没有这个概念（子进程不继承终端，除非显式给 tty）。
func hideConsole(cmd *exec.Cmd) *exec.Cmd {
	return cmd
}
