//go:build !windows

package daemon

import (
	"os/exec"
	"syscall"
)

// configureDetachedProcess 让 daemon 自成一个会话，脱离启动它的终端。
//
// 不这么做的话 daemon 和启动它的 shell 共用控制终端，关掉终端窗口时内核会向该终端
// 的前台进程组发 SIGHUP，daemon 跟着一起死。Windows 上是同一个问题的另一种形式。
//
// 终端会话不受影响：pty.StartWithSize 给每个会话自己 Setsid + Setctty，不依赖
// daemon 有没有控制终端。
func configureDetachedProcess(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
}
