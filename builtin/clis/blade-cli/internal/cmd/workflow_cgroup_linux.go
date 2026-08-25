//go:build linux

package cmd

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// armStepContainmentPre 在启动前建好 cgroup v2 子组并返回 attach:通过 clone3 的
// CgroupFD 让 shell **原子地**诞生在新组里——先 Start 再迁移会留一个窗口,shell
// 抢先 fork 出 setsid 子孙的话,迁移追不上它们,cgroup.kill 就漏杀。
// 建不了子组(权限/v1/非容器)返回 ok=false,调用方回退纯进程组语义。
func armStepContainmentPre() (attach func(*exec.Cmd), killAll func(), dir string, ok bool) {
	base := ownCgroupDir()
	if base == "" {
		return nil, nil, "", false
	}
	dir = filepath.Join(base, fmt.Sprintf("blade-step-%d", time.Now().UnixNano()))
	if err := os.Mkdir(dir, 0o755); err != nil {
		return nil, nil, "", false
	}
	fd, err := syscall.Open(dir, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_CLOEXEC, 0)
	if err != nil {
		_ = os.Remove(dir)
		return nil, nil, "", false
	}
	cg := dir
	attach = func(c *exec.Cmd) {
		if c.SysProcAttr == nil {
			c.SysProcAttr = &syscall.SysProcAttr{}
		}
		c.SysProcAttr.UseCgroupFD = true
		c.SysProcAttr.CgroupFD = fd
	}
	killAll = func() {
		_ = syscall.Close(fd)
		_ = os.WriteFile(filepath.Join(cg, "cgroup.kill"), []byte("1"), 0o644)
		for i := 0; i < 100; i++ { // 组内进程死透后目录才可删
			if os.Remove(cg) == nil {
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
	return attach, killAll, dir, true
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
