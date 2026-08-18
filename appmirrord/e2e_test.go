// e2e_test.go：端到端冒烟验证——真实 daemon（httptest 起在同进程内，走真实
// HTTP）+ 真实编译出来的 computer CLI 二进制，配合桩程序（假 Xvnc/xdotool/import）
// 跑通 launch/幂等/冲突拒绝/坐标越界/全部交互动词。真实 Xvnc/TigerVNC/xdotool/
// ImageMagick 联调需要装了这套桌面协议栈的真实沙盒容器，这台开发机没有，已在
// 真实沙盒容器里手工验证通过，见 tasks.md 任务 4 与 tasks-wp2-wp3.md 任务 9。
package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func buildComputerCLI(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	bin := filepath.Join(dir, "computer")
	cmd := exec.Command("go", "build", "-o", bin, "./cmd/computer")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("编译 computer CLI 失败: %v\n%s", err, out)
	}
	return bin
}

func startTestDaemon(t *testing.T) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", handleHealth)
	mux.HandleFunc("POST /internal/launch", handleLaunch)
	mux.HandleFunc("GET /internal/status", handleStatus)
	srv := httptest.NewServer(requireAuth("test-token", mux))
	t.Cleanup(srv.Close)
	return srv
}

func runCLI(t *testing.T, bin string, env []string, args ...string) (stdout, stderr string, exitCode int) {
	t.Helper()
	cmd := exec.Command(bin, args...)
	cmd.Env = env
	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	err := cmd.Run()
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			return outBuf.String(), errBuf.String(), ee.ExitCode()
		}
		t.Fatalf("运行 computer CLI 失败: %v", err)
	}
	return outBuf.String(), errBuf.String(), 0
}

func TestEndToEndSmoke(t *testing.T) {
	root := setupStubEnv(t) // 复用 app_test.go 的桩 Xvnc/xdotool + appRoot + x11SockDir + launchGrace

	xdotoolLog := filepath.Join(root, "cli-xdotool.log")
	stubXdotool := filepath.Join(root, "stub-cli-xdotool.sh")
	writeExecutable(t, stubXdotool, "#!/bin/sh\necho \"$@\" >> \""+xdotoolLog+"\"\nexit 0\n")

	stubImport := filepath.Join(root, "stub-cli-import.sh")
	writeExecutable(t, stubImport, "#!/bin/sh\nfor last; do :; done\ntouch \"$last\"\nexit 0\n")

	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\nsleep 300\n")

	srv := startTestDaemon(t)
	bin := buildComputerCLI(t)

	env := append(os.Environ(),
		"BLADE_APPMIRRORD="+srv.URL,
		"BLADE_SESSION_ID=e2e-test",
		"BLADE_COMPUTER_CACHE="+filepath.Join(root, "cache.json"),
		"APPMIRRORD_XDOTOOL_BIN="+stubXdotool,
		"APPMIRRORD_IMPORT_BIN="+stubImport,
	)

	// 1. 未 launch 就交互 → 报错引导，不凭空发明目标（design.md 第 3 节）
	_, errOut, code := runCLI(t, bin, env, "click", "--x", "10", "--y", "10")
	if code == 0 || !strings.Contains(errOut, "先调用 computer launch") {
		t.Fatalf("未 launch 时交互动词应该报错引导，got code=%d stderr=%q", code, errOut)
	}

	// 2. launch
	out, errOut, code := runCLI(t, bin, env, "launch", "--exec", app, "--width", "800", "--height", "600", "--", "scene.txt")
	if code != 0 {
		t.Fatalf("launch 应该成功: stdout=%q stderr=%q", out, errOut)
	}
	targetMu.Lock()
	firstPID := current.pid
	targetMu.Unlock()
	if firstPID == 0 {
		t.Fatal("launch 后 daemon 侧应该记录到 pid")
	}

	// 3. status
	out, _, code = runCLI(t, bin, env, "status")
	if code != 0 || !strings.Contains(out, "运行中") {
		t.Fatalf("status 应该显示运行中: %q", out)
	}

	// 4. 幂等 launch：同 exec/args 重复调用不应该拉起第二份进程
	_, errOut, code = runCLI(t, bin, env, "launch", "--exec", app, "--width", "800", "--height", "600", "--", "scene.txt")
	if code != 0 {
		t.Fatalf("幂等 launch 应该成功: %s", errOut)
	}
	targetMu.Lock()
	secondPID := current.pid
	targetMu.Unlock()
	if secondPID != firstPID {
		t.Fatalf("幂等 launch 不应该拉起第二份进程: first=%d second=%d", firstPID, secondPID)
	}

	// 5. 冲突 launch：不同 args，已有目标在运行时应该拒绝
	_, errOut, code = runCLI(t, bin, env, "launch", "--exec", app, "--", "other-scene.txt")
	if code == 0 || !strings.Contains(errOut, "已有其他目标在运行") {
		t.Fatalf("不同 args 的 launch 应该被拒绝: code=%d stderr=%q", code, errOut)
	}

	// 6. click 越界坐标：本地拒绝，不应该真的调用 xdotool
	before, _ := os.ReadFile(xdotoolLog)
	_, errOut, code = runCLI(t, bin, env, "click", "--x", "99999", "--y", "10")
	if code == 0 || !strings.Contains(errOut, "越界") {
		t.Fatalf("越界坐标应该本地拒绝: code=%d stderr=%q", code, errOut)
	}
	after, _ := os.ReadFile(xdotoolLog)
	if !bytes.Equal(before, after) {
		t.Fatal("越界坐标不应该真的调用 xdotool")
	}

	// 6b. drag 越界坐标：起点/终点任一越界都应该本地拒绝，不调用 xdotool
	before, _ = os.ReadFile(xdotoolLog)
	_, errOut, code = runCLI(t, bin, env, "drag", "--from-x", "10", "--from-y", "10", "--to-x", "99999", "--to-y", "10")
	if code == 0 || !strings.Contains(errOut, "越界") {
		t.Fatalf("drag 终点越界应该本地拒绝: code=%d stderr=%q", code, errOut)
	}
	after, _ = os.ReadFile(xdotoolLog)
	if !bytes.Equal(before, after) {
		t.Fatal("drag 越界不应该真的调用 xdotool")
	}

	// 7. 全部交互动词跑一遍
	verbs := [][]string{
		{"click", "--x", "10", "--y", "10"},
		{"click", "--x", "10", "--y", "10", "--button", "right", "--double"},
		{"type", "--text", "hello"},
		{"key", "ctrl+s"},
		{"scroll", "--dy", "40"},
		{"scroll", "--dx", "-40"},
		{"drag", "--from-x", "10", "--from-y", "10", "--to-x", "100", "--to-y", "100"},
		{"wait", "0.01"},
	}
	for _, v := range verbs {
		out, errOut, code = runCLI(t, bin, env, v...)
		if code != 0 {
			t.Fatalf("%v 应该成功: stdout=%q stderr=%q", v, out, errOut)
		}
	}
	if content, err := os.ReadFile(xdotoolLog); err != nil || len(content) == 0 {
		t.Fatalf("xdotool 桩应该记录到调用: err=%v content=%q", err, content)
	}

	// 8. screenshot
	shot := filepath.Join(root, "shot.png")
	out, errOut, code = runCLI(t, bin, env, "screenshot", "-o", shot)
	if code != 0 {
		t.Fatalf("screenshot 应该成功: stdout=%q stderr=%q", out, errOut)
	}
	if _, err := os.Stat(shot); err != nil {
		t.Fatalf("screenshot 应该落盘: %v", err)
	}
}
