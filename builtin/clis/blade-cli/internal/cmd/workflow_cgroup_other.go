//go:build !linux

package cmd

import "os/exec"

// 非 Linux 无 cgroup v2:回退进程组语义(生产目标是 Linux 沙盒)。
func armStepContainmentPre() (attach func(*exec.Cmd), killAll func(), dir string, ok bool) {
	return nil, nil, "", false
}
