package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeExecutable(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o755); err != nil {
		t.Fatal(err)
	}
}

func resetAppState() {
	targetMu.Lock()
	if current != nil && current.cmd != nil && current.cmd.Process != nil {
		_ = current.cmd.Process.Kill()
	}
	current = nil
	targetMu.Unlock()
	xvncMu.Lock()
	if xvncCmd != nil && xvncCmd.Process != nil {
		_ = xvncCmd.Process.Kill()
	}
	xvncCmd = nil
	xvncMu.Unlock()
}

// setupStubEnv 把 appRoot/xvncBin/xdotoolBin/x11SockDir/launchGrace 换成测试用的
// 桩程序与临时目录，测试结束自动还原状态、杀掉本测试拉起的子进程。
func setupStubEnv(t *testing.T) (root string) {
	t.Helper()
	root = t.TempDir()
	appRoot = root

	x11Dir := t.TempDir()
	x11SockDir = x11Dir
	t.Setenv("STUB_X11_DIR", x11Dir)

	stubXvnc := filepath.Join(root, "stub-xvnc.sh")
	writeExecutable(t, stubXvnc, "#!/bin/sh\nmkdir -p \"$STUB_X11_DIR\"\ntouch \"$STUB_X11_DIR/X${1#:}\"\nsleep 300\n")
	xvncBin = stubXvnc

	stubXdotool := filepath.Join(root, "stub-xdotool.sh")
	writeExecutable(t, stubXdotool, "#!/bin/sh\nexit 0\n")
	xdotoolBin = stubXdotool

	launchGrace = 50 * time.Millisecond // 测试不用真等 2s

	t.Cleanup(resetAppState)
	return root
}

func TestValidateExec(t *testing.T) {
	root := setupStubEnv(t)
	good := filepath.Join(root, "app.sh")
	writeExecutable(t, good, "#!/bin/sh\nsleep 300\n")

	if _, err := validateExec(good); err != nil {
		t.Fatalf("合法路径应该通过: %v", err)
	}
	if _, err := validateExec(""); err == nil {
		t.Fatal("空路径应该拒绝")
	}

	outside := t.TempDir()
	outsideExec := filepath.Join(outside, "app.sh")
	writeExecutable(t, outsideExec, "#!/bin/sh\nsleep 300\n")
	if _, err := validateExec(outsideExec); err == nil {
		t.Fatal("appRoot 之外的路径应该拒绝")
	}

	dir := filepath.Join(root, "adir")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := validateExec(dir); err == nil {
		t.Fatal("目录不应该被当成可执行文件接受")
	}

	nonExec := filepath.Join(root, "not-exec.txt")
	if err := os.WriteFile(nonExec, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := validateExec(nonExec); err == nil {
		t.Fatal("不可执行的文件应该拒绝")
	}

	traversal := filepath.Join(root, "..", filepath.Base(outside), "app.sh")
	if _, err := validateExec(traversal); err == nil {
		t.Fatal("经 .. 拼接逃出 appRoot 的路径应该拒绝")
	}

	symlinkEscape := filepath.Join(root, "escape.sh")
	if err := os.Symlink(outsideExec, symlinkEscape); err != nil {
		t.Fatal(err)
	}
	if _, err := validateExec(symlinkEscape); err == nil {
		t.Fatal("appRoot 内指向 appRoot 外的符号链接应该拒绝")
	}
}

func TestLaunchTargetIdempotentAndConflict(t *testing.T) {
	root := setupStubEnv(t)
	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\nsleep 300\n")

	t1, err := launchTarget(app, []string{"a"}, 800, 600)
	if err != nil {
		t.Fatalf("首次 launch 应该成功: %v", err)
	}
	if t1.pid == 0 {
		t.Fatal("应该记录到 pid")
	}

	t2, err := launchTarget(app, []string{"a"}, 800, 600)
	if err != nil {
		t.Fatalf("同 exec/args 重复 launch 应该幂等成功: %v", err)
	}
	if t2.pid != t1.pid {
		t.Fatalf("幂等 launch 不应该拉起第二份进程，got pid %d want %d", t2.pid, t1.pid)
	}

	if _, err := launchTarget(app, []string{"b"}, 800, 600); err == nil {
		t.Fatal("不同 args 但已有目标运行时应该拒绝")
	} else if !strings.Contains(err.Error(), "已有其他目标在运行") {
		t.Fatalf("冲突错误信息不符合预期: %v", err)
	}
}

func TestLaunchTargetImmediateExitReported(t *testing.T) {
	root := setupStubEnv(t)
	app := filepath.Join(root, "boom.sh")
	writeExecutable(t, app, "#!/bin/sh\necho boom-stderr >&2\nexit 1\n")

	_, err := launchTarget(app, nil, 800, 600)
	if err == nil {
		t.Fatal("立刻退出的目标应该报错")
	}
	if !strings.Contains(err.Error(), "随即退出") {
		t.Fatalf("错误信息应该说明是启动后随即退出: %v", err)
	}
}

func TestProcessAlive(t *testing.T) {
	if processAlive(0) {
		t.Fatal("pid 0 不应该判定为存活")
	}
	if processAlive(-1) {
		t.Fatal("负 pid 不应该判定为存活")
	}
	cmd := exec.Command("true")
	if err := cmd.Run(); err != nil {
		t.Fatalf("跑 true 失败: %v", err)
	}
	if processAlive(cmd.Process.Pid) {
		t.Fatal("已退出并回收的进程不应该判定为存活")
	}
}

func TestArgsEqual(t *testing.T) {
	cases := []struct {
		a, b []string
		want bool
	}{
		{nil, nil, true},
		{[]string{}, nil, true},
		{[]string{"a"}, []string{"a"}, true},
		{[]string{"a"}, []string{"b"}, false},
		{[]string{"a"}, []string{"a", "b"}, false},
	}
	for _, c := range cases {
		if got := argsEqual(c.a, c.b); got != c.want {
			t.Errorf("argsEqual(%v, %v) = %v, want %v", c.a, c.b, got, c.want)
		}
	}
}
