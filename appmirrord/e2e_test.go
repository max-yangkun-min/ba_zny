// e2e_test.go：端到端冒烟验证——真实 daemon（httptest 起在同进程内，走真实
// HTTP，globalActor 指向测试构造的 actor）+ 真实编译出来的 computer CLI 二进制，
// 配合桩程序（假 Xvnc/xdotool/import）跑通 launch/幂等/冲突拒绝/坐标越界/
// 全部交互动词。真实 Xvnc/TigerVNC/xdotool/ImageMagick 联调需要装了这套桌面
// 协议栈的真实沙盒容器，这台开发机没有，已在真实沙盒容器里手工验证通过。
package main

import (
	"bytes"
	"encoding/json"
	"io"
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

// startTestDaemon 起一个真实 HTTP server 承载 handleHealth/handleLaunch/
// handleStatus/handleStream，并把 globalActor 指向新构造的测试 actor——
// CLI 二进制通过 BLADE_APPMIRRORD 指向这个 server，走的是完整的
// HTTP 请求/响应链路，不是直接函数调用。
func startTestDaemon(t *testing.T, max, displayBase, wsPortBase int) (*httptest.Server, *daemonActor) {
	t.Helper()
	actor := newTestActor(t, max, displayBase, wsPortBase)
	setGlobalActorForTest(actor)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", handleHealth)
	mux.HandleFunc("POST /internal/launch", handleLaunch)
	mux.HandleFunc("GET /internal/status", handleStatus)
	mux.HandleFunc("POST "+registerSessionTokenPath, handleRegisterSessionToken)
	srv := httptest.NewServer(requireAuth("test-token", mux))
	t.Cleanup(srv.Close)
	return srv, actor
}

// registerTestSessionToken 模拟宿主侧 _docker_appmirrord.py 的行为：生成一个
// per-session 随机 token，调用 /internal/register-session-token（用全局
// token 鉴权）告诉 appmirrord，再把这个值原样返回给调用方去注入 CLI 的执行
// 环境——跟真实环境下 compose_blade_cli_env 拿到的是同一个值。
func registerTestSessionToken(t *testing.T, srv *httptest.Server, sessionID string) string {
	t.Helper()
	token := sessionID + "-token"
	body, err := json.Marshal(registerSessionTokenRequest{SessionID: sessionID, Token: token})
	if err != nil {
		t.Fatalf("构造注册请求失败: %v", err)
	}
	req, err := http.NewRequest(http.MethodPost, srv.URL+registerSessionTokenPath, bytes.NewReader(body))
	if err != nil {
		t.Fatalf("构造注册请求失败: %v", err)
	}
	req.Header.Set("X-Appmirrord-Token", "test-token")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("注册 session token 失败: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("注册 session token 应该成功，实际 status=%d body=%q", resp.StatusCode, b)
	}
	var payload struct {
		Data struct {
			BootID string `json:"boot_id"`
		} `json:"data"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatalf("解析 session token 注册响应失败: %v", err)
	}
	if payload.Data.BootID != bootID {
		t.Fatalf("注册响应必须绑定当前 boot_id: got=%q want=%q", payload.Data.BootID, bootID)
	}
	return token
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

func TestHealthExposesTokenFingerprintWithoutToken(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/health", nil)
	rec := httptest.NewRecorder()

	handleHealth(rec, req)

	var payload struct {
		Data struct {
			BootID           string `json:"boot_id"`
			TokenFingerprint string `json:"token_fingerprint"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("解析 health 响应失败: %v", err)
	}
	if payload.Data.BootID == "" {
		t.Fatal("health 必须保留 boot_id")
	}
	if payload.Data.TokenFingerprint != globalTokenFingerprint() {
		t.Fatalf("health token 指纹不匹配: got=%q", payload.Data.TokenFingerprint)
	}
	if strings.Contains(rec.Body.String(), globalToken) {
		t.Fatal("health 不能泄露全局 token 原文")
	}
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

	srv, actor := startTestDaemon(t, 4, 99, 16200)
	bin := buildComputerCLI(t)

	env := append(os.Environ(),
		"BLADE_APPMIRRORD="+srv.URL,
		"BLADE_SESSION_ID=e2e-test",
		// 宿主侧 compose_blade_cli_env（server/deps.py）在真实环境下会生成
		// 一个随机 token、调用 /internal/register-session-token 注册给
		// appmirrord，再注入进 CLI 的执行环境（见 auth.go 头注释）；测试里
		// 没有宿主参与，registerTestSessionToken 模拟同样的注册动作。
		"BLADE_APPMIRRORD_SESSION_TOKEN="+registerTestSessionToken(t, srv, "e2e-test"),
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
	if !testStatus(t, actor, "e2e-test").running {
		t.Fatal("launch 后 daemon 侧应该记录到正在运行的目标")
	}
	firstDisplay := testStatus(t, actor, "e2e-test").display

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
	if got := testStatus(t, actor, "e2e-test").display; got != firstDisplay {
		t.Fatalf("幂等 launch 不应该换一块显示器: first=%q second=%q", firstDisplay, got)
	}

	// 5. 换目标 launch：不同 args，已有目标在运行时不再拒绝，而是自动换成
	// 新的（深度 review 抓出来的问题：拒绝这道关卡挡不住真实发生的事，
	// agent 撞上拒绝之后会自己动手 pkill 掉旧目标，效果一样、只是更糙）。
	out, errOut, code = runCLI(t, bin, env, "launch", "--exec", app, "--", "other-scene.txt")
	if code != 0 {
		t.Fatalf("不同 args 的 launch 应该自动换成新目标，不应该被拒绝: stdout=%q stderr=%q", out, errOut)
	}
	statusAfterReplace := testStatus(t, actor, "e2e-test")
	if !statusAfterReplace.running {
		t.Fatal("换目标之后新的应该在跑")
	}
	if len(statusAfterReplace.args) != 1 || statusAfterReplace.args[0] != "other-scene.txt" {
		t.Fatalf("应该记录成新的 args，实际 %v", statusAfterReplace.args)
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

// TestEndToEndMultiSession 是这次重写的核心验收场景：同一用户的两个并发
// 会话（不同 BLADE_SESSION_ID）各自 launch 不同的应用，应该都成功拿到
// 各自独立的虚拟屏幕（不同 display），互不阻塞、互不可见对方的状态——
// 这在旧的单目标模型下是做不到的（第二个 session 会被"已有其他目标在运行"
// 拒绝）。
func TestEndToEndMultiSession(t *testing.T) {
	root := setupStubEnv(t)

	appA := filepath.Join(root, "app-a.sh")
	writeExecutable(t, appA, "#!/bin/sh\nsleep 300\n")
	appB := filepath.Join(root, "app-b.sh")
	writeExecutable(t, appB, "#!/bin/sh\nsleep 300\n")

	srv, actor := startTestDaemon(t, 4, 150, 16300)
	bin := buildComputerCLI(t)

	envFor := func(sessionID string) []string {
		return append(os.Environ(),
			"BLADE_APPMIRRORD="+srv.URL,
			"BLADE_SESSION_ID="+sessionID,
			"BLADE_APPMIRRORD_SESSION_TOKEN="+registerTestSessionToken(t, srv, sessionID),
			"BLADE_COMPUTER_CACHE="+filepath.Join(root, "cache-"+sessionID+".json"),
		)
	}

	_, errOut, code := runCLI(t, bin, envFor("session-a"), "launch", "--exec", appA, "--width", "800", "--height", "600")
	if code != 0 {
		t.Fatalf("session-a launch 应该成功: %s", errOut)
	}
	_, errOut, code = runCLI(t, bin, envFor("session-b"), "launch", "--exec", appB, "--width", "1024", "--height", "768")
	if code != 0 {
		t.Fatalf("session-b launch 应该成功（不应该被 session-a 的目标挡住）: %s", errOut)
	}

	statusA := testStatus(t, actor, "session-a")
	statusB := testStatus(t, actor, "session-b")
	if !statusA.running || !statusB.running {
		t.Fatalf("两个 session 都应该处于运行中: A=%+v B=%+v", statusA, statusB)
	}
	if statusA.display == statusB.display {
		t.Fatalf("两个 session 应该拿到不同的 display，实际都是 %q", statusA.display)
	}
	if statusA.exec == statusB.exec {
		t.Fatal("两个 session 应该各自记录自己的 exec，不应该串台")
	}

	// CLI 侧 status 也要各自只看到自己的目标，互不可见对方。
	outA, _, code := runCLI(t, bin, envFor("session-a"), "status")
	if code != 0 || !strings.Contains(outA, filepath.Base(appA)) || strings.Contains(outA, filepath.Base(appB)) {
		t.Fatalf("session-a 的 status 应该只看到自己的目标: %q", outA)
	}
	outB, _, code := runCLI(t, bin, envFor("session-b"), "status")
	if code != 0 || !strings.Contains(outB, filepath.Base(appB)) || strings.Contains(outB, filepath.Base(appA)) {
		t.Fatalf("session-b 的 status 应该只看到自己的目标: %q", outB)
	}
}

// TestEndToEndSessionTokenBlocksCrossSessionForgery 直接复现 Codex review
// 指出的那个漏洞场景：同一个持久容器里，session A 的（不可信）代码不通过
// computer CLI，直接连 appmirrord 的 loopback 端口，在请求里把 session 参数
// 填成 session B，试图观察/操作 session B 的目标。走真实 HTTP + requireAuth
// 中间件（不是绕过鉴权直接调 handler 函数），确认这条路径现在会被拒绝——
// 不带 session B 的 token 直接被 403，带着 session A 自己的 token 冒充
// session B 同样被 403（不能靠"反正带了个 token"就蒙混过关，必须是那个
// session 对应的正确 token）。
func TestEndToEndSessionTokenBlocksCrossSessionForgery(t *testing.T) {
	root := setupStubEnv(t)
	appA := filepath.Join(root, "app-a.sh")
	writeExecutable(t, appA, "#!/bin/sh\nsleep 300\n")
	appB := filepath.Join(root, "app-b.sh")
	writeExecutable(t, appB, "#!/bin/sh\nsleep 300\n")

	srv, _ := startTestDaemon(t, 4, 170, 16400)
	bin := buildComputerCLI(t)

	tokenA := registerTestSessionToken(t, srv, "session-a")
	tokenB := registerTestSessionToken(t, srv, "session-b")
	envFor := func(sessionID, token string) []string {
		return append(os.Environ(),
			"BLADE_APPMIRRORD="+srv.URL,
			"BLADE_SESSION_ID="+sessionID,
			"BLADE_APPMIRRORD_SESSION_TOKEN="+token,
			"BLADE_COMPUTER_CACHE="+filepath.Join(root, "cache-forge-"+sessionID+".json"),
		)
	}

	if _, errOut, code := runCLI(t, bin, envFor("session-a", tokenA), "launch", "--exec", appA); code != 0 {
		t.Fatalf("session-a launch 应该成功: %s", errOut)
	}
	if _, errOut, code := runCLI(t, bin, envFor("session-b", tokenB), "launch", "--exec", appB); code != 0 {
		t.Fatalf("session-b launch 应该成功: %s", errOut)
	}

	get := func(url string, headers map[string]string) (status int, body string) {
		req, err := http.NewRequest(http.MethodGet, url, nil)
		if err != nil {
			t.Fatalf("构造请求失败: %v", err)
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("请求失败: %v", err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(b)
	}

	statusURL := srv.URL + "/internal/status?session=session-b"

	if status, body := get(statusURL, nil); status != http.StatusForbidden {
		t.Fatalf("不带任何 session token 直连 loopback 查 session-b 状态，应该 403，实际 status=%d body=%q", status, body)
	}

	forged := map[string]string{"X-Appmirrord-Session-Token": tokenA}
	if status, body := get(statusURL, forged); status != http.StatusForbidden {
		t.Fatalf("拿 session-a 自己的 token 冒充查 session-b 状态，应该 403，实际 status=%d body=%q", status, body)
	}

	legit := map[string]string{"X-Appmirrord-Session-Token": tokenB}
	if status, body := get(statusURL, legit); status != http.StatusOK {
		t.Fatalf("session-b 自己的 token 查自己的状态应该放行，实际 status=%d body=%q", status, body)
	} else if !strings.Contains(body, filepath.Base(appB)) {
		t.Fatalf("放行之后应该看到 session-b 自己的目标: %q", body)
	}
}
