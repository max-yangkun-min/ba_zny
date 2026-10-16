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
		for i := 0; i < 100; i++ {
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
		if rest, found := strings.CutPrefix(line, "0::"); found {
			return filepath.Join("/sys/fs/cgroup", strings.TrimSpace(rest))
		}
	}
	return ""
}
