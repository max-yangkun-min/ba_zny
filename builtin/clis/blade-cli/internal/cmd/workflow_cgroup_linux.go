//go:build linux

package cmd

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// armStepContainment 尝试把步骤进程放进独立的 cgroup v2 子组:setsid(2) 逃逸出
// 进程组/会话的子孙,进程组信号够不着,但 cgroup 成员关系跟随 fork 传播,
// `cgroup.kill` 能一锅端。容器里通常对自身 cgroup 子树有写权限(无 controller
// 下放的 leaf 允许建子组);建不了(权限/cgroup v1/非容器)就返回 ok=false,
// 调用方回退到进程组语义。
func armStepContainment(pid int) (killAll func(), dir string, ok bool) {
	base := ownCgroupDir()
	if base == "" {
		return nil, "", false
	}
	dir = filepath.Join(base, fmt.Sprintf("blade-step-%d-%d", pid, time.Now().UnixNano()))
	if err := os.Mkdir(dir, 0o755); err != nil {
		return nil, "", false
	}
	if err := os.WriteFile(filepath.Join(dir, "cgroup.procs"), []byte(strconv.Itoa(pid)), 0o644); err != nil {
		_ = os.Remove(dir)
		return nil, "", false
	}
	cg := dir
	return func() {
		_ = os.WriteFile(filepath.Join(cg, "cgroup.kill"), []byte("1"), 0o644)
		for i := 0; i < 100; i++ { // 组内进程死透后目录才可删
			if os.Remove(cg) == nil {
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
	}, dir, true
}

func ownCgroupDir() string {
	raw, err := os.ReadFile("/proc/self/cgroup")
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(raw), "\n") {
		// cgroup v2 统一层级:0::/path
		if rest, found := strings.CutPrefix(line, "0::"); found {
			return filepath.Join("/sys/fs/cgroup", strings.TrimSpace(rest))
		}
	}
	return ""
}
