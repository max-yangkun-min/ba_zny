//go:build !windows

package daemon

import (
	"os"
	"os/exec"
	"syscall"
	"testing"
)

// 起一个真进程验证它确实脱离了我们——只断言 SysProcAttr 字段的话，拼错标志位或者
// 调用点漏了都测不出来。
//
// 断言用进程组：syscall.Getsid 在 Linux 的标准库里没有（只有 darwin 有），而 setsid
// 会让子进程同时成为新会话和新进程组的首进程，查进程组能覆盖同一件事且各平台都有。
func TestDetachedChildLeavesOurProcessGroup(t *testing.T) {
	if !detachedAttr().Setsid {
		t.Fatal("没有设置 Setsid：daemon 会留在启动它的终端会话里，关窗口时收到 SIGHUP")
	}

	cmd := exec.Command("/bin/cat") // 读 stdin，管道不关就一直活着，不需要 sleep
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatalf("stdin pipe: %v", err)
	}
	configureDetachedProcess(cmd)
	if err := cmd.Start(); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer func() {
		_ = stdin.Close()
		_ = cmd.Wait()
	}()

	// Start 返回时子进程已经 execve 完毕，setsid 早于 exec，这里读到的是最终状态。
	childPgid, err := syscall.Getpgid(cmd.Process.Pid)
	if err != nil {
		t.Fatalf("getpgid child: %v", err)
	}
	ourPgid, err := syscall.Getpgid(os.Getpid())
	if err != nil {
		t.Fatalf("getpgid self: %v", err)
	}
	if childPgid == ourPgid {
		t.Fatalf("子进程仍和我们同组 (pgid=%d)，终端关闭时会一起被带走", childPgid)
	}
	if childPgid != cmd.Process.Pid {
		t.Fatalf("子进程不是新会话的首进程：pgid=%d pid=%d", childPgid, cmd.Process.Pid)
	}
}

func detachedAttr() *syscall.SysProcAttr {
	cmd := exec.Command("/bin/cat")
	configureDetachedProcess(cmd)
	return cmd.SysProcAttr
}
