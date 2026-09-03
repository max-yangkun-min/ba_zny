//go:build windows

package daemon

import (
	"os/exec"
	"testing"
)

// Windows 上验不了"关掉窗口还活着"，能验的是这两个标志都在——少了 detachedProcess
// 就还挂在启动它的控制台上，窗口一关就被杀。
func TestDetachedProcessFlags(t *testing.T) {
	cmd := exec.Command("cmd.exe", "/c", "exit")
	configureDetachedProcess(cmd)
	if cmd.SysProcAttr == nil {
		t.Fatal("没有设置 SysProcAttr")
	}
	flags := cmd.SysProcAttr.CreationFlags
	if flags&detachedProcess == 0 {
		t.Error("缺 DETACHED_PROCESS：进程仍然挂在启动它的控制台上")
	}
	if flags&createNewProcessGroup == 0 {
		t.Error("缺 CREATE_NEW_PROCESS_GROUP：Ctrl+C 会连 daemon 一起停掉")
	}
}
