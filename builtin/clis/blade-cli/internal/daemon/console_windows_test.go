//go:build windows

package daemon

import (
	"os/exec"
	"syscall"
	"testing"
)

// Windows 上验不了"子进程有没有真的弹窗"，能验的是标志确实设上了。
//
// 这条不能省：daemon 自己是 DETACHED_PROCESS 启动的（没有控制台），子进程少这个
// 标志就会被系统分到一个新的控制台窗口，用户桌面上持续闪黑窗。而
// configureCommandProcessGroup 是**整个覆盖** SysProcAttr 的，调用点自己设的
// HideWindow 会被它抹掉——所以断言必须打在这个函数上，而不是某个调用点。
func TestCommandProcessGroupHidesConsole(t *testing.T) {
	cmd := exec.Command("cmd.exe", "/c", "exit")
	configureCommandProcessGroup(cmd)
	if cmd.SysProcAttr == nil {
		t.Fatal("没有设置 SysProcAttr")
	}
	if !cmd.SysProcAttr.HideWindow {
		t.Error("缺 HideWindow：子进程会被分配到新的控制台窗口并弹出来")
	}
	// 进程组标志不能被新增的 HideWindow 挤掉：执行中的命令靠它整组终止。
	flags := cmd.SysProcAttr.CreationFlags
	if flags&createNewProcessGroup == 0 {
		t.Error("缺 CREATE_NEW_PROCESS_GROUP：取消执行时没法整组终止")
	}
	if flags&createSuspended == 0 {
		t.Error("缺 CREATE_SUSPENDED：进程组接管前不应先跑起来")
	}
}

// hideConsole 要能合进已有的 CreationFlags，而不是把它覆盖掉。
//
// 真实调用序列里有先设进程组、再设隐藏窗口的组合，直接赋值会把前一个抹掉。
func TestHideConsoleMergesExistingFlags(t *testing.T) {
	cmd := exec.Command("cmd.exe", "/c", "exit")
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createNewProcessGroup}
	hideConsole(cmd)
	if !cmd.SysProcAttr.HideWindow {
		t.Error("缺 HideWindow")
	}
	if cmd.SysProcAttr.CreationFlags&createNewProcessGroup == 0 {
		t.Error("hideConsole 覆盖了已有的 CreationFlags")
	}

	// 完全没设过 SysProcAttr 时也要能work（nil 解引用会 panic）。
	bare := exec.Command("cmd.exe", "/c", "exit")
	hideConsole(bare)
	if bare.SysProcAttr == nil || !bare.SysProcAttr.HideWindow {
		t.Error("SysProcAttr 为 nil 时没有正确设置 HideWindow")
	}
}
