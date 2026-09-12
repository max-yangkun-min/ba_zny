//go:build windows

package daemon

import (
	"os/exec"
	"syscall"
)

// hideConsole 让这个子进程不分配到控制台窗口。
//
// daemon 自己是用 DETACHED_PROCESS 起的（见 detach_windows.go），因此它**没有
// 控制台**。Windows 的行为是：一个没有控制台的进程去 CreateProcess 一个 console
// 程序时，系统会给这个子进程新分配一个控制台窗口。于是每次子进程启动，用户桌面
// 上就闪一下黑窗。
//
// 这不需要用户看到：巡检、版本探测、taskkill 都是后台动作，输出本来就走管道或
// 直接丢弃。加 HideWindow 之后子进程仍然正常拿到 stdio，只是不弹窗。
//
// 注意不要用它包终端会话（terminal_process_windows.go）：那条路径走 ConPTY，
// 由它自己建伪控制台，套这个标志反而会把终端弄坏。
func hideConsole(cmd *exec.Cmd) *exec.Cmd {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	// 合并而不是覆盖：调用方可能已经设过 CreationFlags（进程组、挂起启动等），
	// 直接赋值会把它们抹掉。
	cmd.SysProcAttr.HideWindow = true
	return cmd
}
