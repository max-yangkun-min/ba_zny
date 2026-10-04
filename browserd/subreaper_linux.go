//go:build linux

package main

import (
	"log"
	"syscall"
)

// makeSubreaper 把本进程注册为 child subreaper（prctl(PR_SET_CHILD_SUBREAPER)）。
// 容器 PID 1 是 sleep infinity，不会 reap 任何进程；Chrome 主进程异常退出
// （OOM/崩溃）时，它还没退出干净的 renderer/gpu/utility 子进程会被重新挂到
// PID 1 下——PID 1 永远不 wait()，这些子进程就变成永久占着 pid 槽位的僵尸
// （压测实锤：高并发 + 持续内存压力场景下，几分钟内能攒下几十个）。注册为
// subreaper 后，这些孤儿会被重新挂到本进程下，交给 reapChildren() 统一收尸。
func makeSubreaper() {
	const prSetChildSubreaper = 36 // linux/prctl.h：PR_SET_CHILD_SUBREAPER
	if _, _, errno := syscall.Syscall(syscall.SYS_PRCTL, prSetChildSubreaper, 1, 0); errno != 0 {
		log.Printf("注册 child subreaper 失败（非 Linux 或权限不足，孤儿子进程可能无法被回收）: %v", errno)
	}
}
