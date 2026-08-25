//go:build !windows

package cmd

import (
	"fmt"
	"os"
	"os/exec"
	"syscall"
)

// armGroupReaper 启动一个独立看门狗进程,兜住"CLI 本身被 SIGKILL"的窗口:
// Pdeathsig 只会打到直接的 /bin/sh 子进程,步骤里派生的管道/后台子孙仍在
// 独立进程组里存活,可以在工作流"已取消"之后继续改工作区。
//
// 机制:看门狗的 stdin 接一根只有 CLI 持有写端的管道。CLI 无论怎么死
// (包括 SIGKILL),内核都会关闭写端 → 看门狗 read 到 EOF → SIGKILL 整组。
// 正常/超时路径调用返回的 disarm():先写一行 "done" 再关写端,看门狗读到
// 整行即安静退出——避免在组已死、pgid 被复用后误杀无辜进程。
func armGroupReaper(pgid int, cgroupDir string) (disarm func()) {
	r, w, err := os.Pipe()
	if err != nil {
		return func() {}
	}
	// read 读到整行(disarm)→ 退出;EOF(CLI 死亡)→ 补刀整组。
	// 写法必须是 `kill -9 -PGID`:dash(Ubuntu /bin/sh)不认符号信号名 -KILL,
	// 也不认 `--` 分隔;数字信号 + 直接负数是 dash/bash/macOS sh 的交集。
	// 有 cgroup 收容时顺带 cgroup.kill,连 setsid 逃逸的子孙一起清。
	extra := ""
	if cgroupDir != "" {
		extra = fmt.Sprintf("; echo 1 > %s/cgroup.kill 2>/dev/null", cgroupDir)
	}
	script := fmt.Sprintf("if ! read -r line; then kill -9 -%d 2>/dev/null%s; fi", pgid, extra)
	reaper := exec.Command("/bin/sh", "-c", script)
	reaper.Stdin = r
	// 看门狗必须脱离外层工作流 PGID:docker 取消路径按 PGID 整组 SIGKILL,
	// 看门狗若同组会跟 CLI 一起死,管道 EOF 就永远没人处理了。
	reaper.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := reaper.Start(); err != nil {
		_ = r.Close()
		_ = w.Close()
		return func() {}
	}
	_ = r.Close()
	go func() { _ = reaper.Wait() }()
	return func() {
		_, _ = w.Write([]byte("done\n"))
		_ = w.Close()
	}
}
