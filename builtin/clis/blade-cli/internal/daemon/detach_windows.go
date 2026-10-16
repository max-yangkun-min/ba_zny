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

func configureDetachedProcess(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: detachedProcess | createNewProcessGroup,
	}
}
