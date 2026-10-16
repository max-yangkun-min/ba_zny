//go:build !windows

package cmd

import (
	"fmt"
	"os"
	"os/exec"
	"syscall"
)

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
