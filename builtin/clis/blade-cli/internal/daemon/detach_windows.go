//go:build windows

package daemon

import (
	"os/exec"
	"syscall"
)

// detachedProcess 让新进程完全不挂在任何控制台上。
//
// 不加这个标志时，daemon 继承的是启动它的那个 PowerShell 窗口的控制台：窗口一关，
// Windows 会向该控制台上的所有进程发 CTRL_CLOSE_EVENT，几秒后强制终止——用户看到
// 的就是「关掉 PowerShell，连接程序就没了」。
const detachedProcess = 0x00000008

// configureDetachedProcess 让 daemon 脱离启动它的那个窗口活下去。
//
// 没有控制台不影响它干活：自己的输出走日志文件，命令执行走管道，终端会话由 ConPTY
// 自带伪控制台。再加 createNewProcessGroup 是为了 Ctrl+C——那个信号只发给发起它的
// 进程组，daemon 不该跟着退出。
//
// 这里只解决「窗口关了还在」。注销或重启电脑之后自动回来是另一件事，需要用户会话级
// 的自启（计划任务 / LaunchAgent / systemd --user），本函数不负责。
func configureDetachedProcess(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: detachedProcess | createNewProcessGroup,
	}
}
