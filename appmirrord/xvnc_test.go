package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// writeGeometryStub 生成一个有状态的假 xdotool：
//   - search --pid 返回固定的窗口 id 列表；
//   - getwindowgeometry --shell <id> 默认按 initialSizes 回应，一旦对某个 id 执行过
//     windowsize，之后该 id 的 getwindowgeometry 会如实返回被 resize 后的新尺寸——
//     用状态目录模拟"resize 真的会改变后续查询结果"，这样才能测出 fitWindow
//     "resize 后还要连续几轮确认稳定"这条新逻辑，纯静态桩测不出这个行为。
//   - windowmove/windowsize 调用原样记录到 log，供断言调用顺序/次数。
func writeGeometryStub(
	t *testing.T, log string, windowIDs []string, initialSizes map[string][2]int,
) (stub, stateDir string) {
	t.Helper()
	root := t.TempDir()
	stateDir = filepath.Join(root, "state")
	if err := os.Mkdir(stateDir, 0o755); err != nil {
		t.Fatal(err)
	}
	stub = filepath.Join(root, "stub-xdotool-geometry.sh")

	var script strings.Builder
	script.WriteString("#!/bin/sh\n")
	script.WriteString("echo \"$@\" >> \"" + log + "\"\n")
	script.WriteString("STATE_DIR=\"" + stateDir + "\"\n")
	script.WriteString("case \"$1\" in\n")
	script.WriteString("  search)\n")
	for _, id := range windowIDs {
		script.WriteString("    echo \"" + id + "\"\n")
	}
	script.WriteString("    ;;\n")
	script.WriteString("  getwindowgeometry)\n")
	script.WriteString("    id=\"$3\"\n")
	script.WriteString("    if [ -f \"$STATE_DIR/$id\" ]; then\n")
	script.WriteString("      cat \"$STATE_DIR/$id\"\n")
	script.WriteString("    else\n")
	first := true
	for id, wh := range initialSizes {
		branch := "if"
		if !first {
			branch = "elif"
		}
		first = false
		script.WriteString("      " + branch + " [ \"$id\" = \"" + id + "\" ]; then\n")
		script.WriteString("        echo \"WIDTH=" + itoa(wh[0]) + "\"\n")
		script.WriteString("        echo \"HEIGHT=" + itoa(wh[1]) + "\"\n")
	}
	if !first {
		script.WriteString("      fi\n")
	}
	script.WriteString("    fi\n")
	script.WriteString("    ;;\n")
	script.WriteString("  windowsize)\n")
	script.WriteString("    id=\"$2\"; w=\"$3\"; h=\"$4\"\n")
	script.WriteString("    echo \"WIDTH=$w\" > \"$STATE_DIR/$id\"\n")
	script.WriteString("    echo \"HEIGHT=$h\" >> \"$STATE_DIR/$id\"\n")
	script.WriteString("    ;;\n")
	script.WriteString("esac\n")
	script.WriteString("exit 0\n")

	writeExecutable(t, stub, script.String())
	return stub, stateDir
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

// TestStartXvncClearsStaleHandleAfterReadyTimeout 真实复现过的坑（旧场景：
// TestEnsureXvncClearsStaleHandleAfterReadyTimeout）：Xtigervnc 进程拉起来了，
// 但迟迟没建出 X11 socket——就绪超时之后 startXvnc 必须返回 nil cmd（不能让
// 调用方以为拿到了一个可用实例），且这个卡住的进程要被杀掉，不能留成孤儿。
func TestStartXvncClearsStaleHandleAfterReadyTimeout(t *testing.T) {
	setupStubEnv(t)
	origMax, origDelay := xvncReadyMaxAttempts.Load(), xvncReadyPollDelayNs.Load()
	xvncReadyMaxAttempts.Store(3)
	xvncReadyPollDelayNs.Store(int64(10 * time.Millisecond))
	t.Cleanup(func() {
		xvncReadyMaxAttempts.Store(origMax)
		xvncReadyPollDelayNs.Store(origDelay)
	})

	root := t.TempDir()
	stuckXvnc := filepath.Join(root, "stub-xvnc-stuck.sh")
	writeExecutable(t, stuckXvnc, "#!/bin/sh\nsleep 300\n")
	xvncBin = stuckXvnc

	cmd, exited, err := startXvnc("199", 800, 600)
	if err == nil {
		t.Fatal("socket 一直不就绪时，startXvnc 应该返回超时错误")
	}
	if cmd != nil || exited != nil {
		t.Fatal("超时失败时不应该返回可用的 cmd/exited，调用方不能误以为拿到了一个可用实例")
	}

	// 换一个正常的桩，验证下一次 startXvnc 真的会重新尝试拉起并成功，不受
	// 上一次失败尝试的任何残留状态影响（新模型没有全局 xvncCmd 可以卡住，
	// 每次调用都是全新的局部变量）。
	workingXvnc := filepath.Join(root, "stub-xvnc-working.sh")
	writeExecutable(t, workingXvnc, "#!/bin/sh\nmkdir -p \"$STUB_X11_DIR\"\ntouch \"$STUB_X11_DIR/X${1#:}\"\nsleep 300\n")
	xvncBin = workingXvnc
	xvncReadyMaxAttempts.Store(100) // -race 下进程启动可能超过前一场景的 30ms 超时

	if _, _, err := startXvnc("199", 800, 600); err != nil {
		t.Fatalf("换成正常的桩之后，startXvnc 应该能重新拉起成功: %v", err)
	}
}

// TestWaitXvncReadyReturnsPromptlyWhenProcessDiesInsteadOfWaitingFullTimeout
// 真实存在的坑（Codex review 指出）：startXvncProcess/waitXvncReady 拆开之后，
// launchWorker 会在进程刚拉起、还没等 socket 就绪之前就把它登记进
// shutdownGuard——shutdown 期间 guard 确实会立刻杀掉这个进程，但如果
// waitXvncReady 的轮询循环对此一无所知，还是会傻等到
// xvncReadyMaxAttempts×xvncReadyPollDelay（默认 5s）耗尽才返回，只是把
// "进程变成 OS 孤儿"换成了"优雅关闭被一个已经死掉的进程的收尾拖住 5 秒"，
// 没有真正解决问题（main.go 的优雅关闭预算只有 2s）。验证：进程在轮询期间
// 被外部杀掉（模拟 shutdownGuard 的行为）时，waitXvncReady 应该在下一轮
// 检查时就发现进程已经不在了并立刻返回错误，不需要等满整个超时预算。
func TestWaitXvncReadyReturnsPromptlyWhenProcessDiesInsteadOfWaitingFullTimeout(t *testing.T) {
	setupStubEnv(t)
	origMax, origDelay := xvncReadyMaxAttempts.Load(), xvncReadyPollDelayNs.Load()
	xvncReadyMaxAttempts.Store(100) // 给足轮询次数
	xvncReadyPollDelayNs.Store(int64(10 * time.Millisecond))
	t.Cleanup(func() {
		xvncReadyMaxAttempts.Store(origMax)
		xvncReadyPollDelayNs.Store(origDelay)
	})

	root := t.TempDir()
	stuckXvnc := filepath.Join(root, "stub-xvnc-stuck.sh")
	writeExecutable(t, stuckXvnc, "#!/bin/sh\nsleep 300\n")
	xvncBin = stuckXvnc

	cmd, _, err := startXvncProcess("199", 800, 600)
	if err != nil {
		t.Fatalf("startXvncProcess 应该成功: %v", err)
	}

	// 模拟 shutdownGuard 在 waitXvncReady 还在轮询期间就把进程杀掉。
	go func() {
		time.Sleep(30 * time.Millisecond)
		_ = cmd.Process.Kill()
	}()

	start := time.Now()
	if err := waitXvncReady(cmd, "199"); err == nil {
		t.Fatal("进程已经被杀掉，socket 永远不会就绪，waitXvncReady 应该返回错误")
	}
	elapsed := time.Since(start)
	// 100×10ms = 1s 是完整超时预算；进程在 30ms 时被杀，应该在下一轮（最多
	// 一个 pollDelay 之后）就发现并返回，远小于完整预算。
	if elapsed >= 500*time.Millisecond {
		t.Fatalf("进程已经死了，waitXvncReady 应该很快发现并返回，不该傻等到完整超时预算——实际耗时 %v", elapsed)
	}
}

// TestStartXvncBindsToLoopbackOnly 真实的跨用户隔离缺口（旧场景：
// TestEnsureXvncBindsToLoopbackOnly）：-SecurityTypes None 关掉了 VNC 密码
// 认证，这个决策成立的前提是 RFB 端口本身不可能被鉴权代理以外的人直接连上。
func TestStartXvncBindsToLoopbackOnly(t *testing.T) {
	setupStubEnv(t)

	root := t.TempDir()
	log := filepath.Join(root, "xvnc-args.log")
	stub := filepath.Join(root, "stub-xvnc-record-args.sh")
	writeExecutable(t, stub, `#!/bin/sh
echo "$@" >> "`+log+`"
mkdir -p "$STUB_X11_DIR"
touch "$STUB_X11_DIR/X${1#:}"
sleep 300
`)
	xvncBin = stub

	if _, _, err := startXvnc("199", 800, 600); err != nil {
		t.Fatalf("startXvnc 应该成功: %v", err)
	}

	content, err := os.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(content), "-localhost") {
		t.Fatalf("Xvnc 启动命令行必须带 -localhost，把未鉴权的 RFB 端口收紧到回环，实际命令行：%s", content)
	}
}

// TestStartXvncIgnoresStaleSocketFileFromPreviousProcess 真实存在的坑（旧
// 场景：TestEnsureXvncIgnoresStaleSocketFileFromPreviousProcess）：SIGKILL
// 不会给旧的 Xtigervnc 机会清理自己创建的 X11 unix socket 文件，就绪判据不能
// 被上一个已死进程留下的陈旧路径骗过去。
func TestStartXvncIgnoresStaleSocketFileFromPreviousProcess(t *testing.T) {
	root := setupStubEnv(t)
	origMax, origDelay := xvncReadyMaxAttempts.Load(), xvncReadyPollDelayNs.Load()
	xvncReadyMaxAttempts.Store(3)
	xvncReadyPollDelayNs.Store(int64(10 * time.Millisecond))
	t.Cleanup(func() {
		xvncReadyMaxAttempts.Store(origMax)
		xvncReadyPollDelayNs.Store(origDelay)
	})
	_ = root

	if err := os.WriteFile(x11SocketPath("199"), nil, 0o644); err != nil {
		t.Fatal(err)
	}

	stuckXvnc := filepath.Join(t.TempDir(), "stub-xvnc-stuck.sh")
	writeExecutable(t, stuckXvnc, "#!/bin/sh\nsleep 300\n")
	xvncBin = stuckXvnc

	if _, _, err := startXvnc("199", 800, 600); err == nil {
		t.Fatal("陈旧 socket 文件不应该被当成新进程已经就绪的证据——新进程从来没建过自己的 socket，应该超时报错")
	}
}

func TestLargestWindowForPIDPicksBiggerArea(t *testing.T) {
	root := t.TempDir()
	log := filepath.Join(root, "xdotool.log")
	stub, _ := writeGeometryStub(t, log, []string{"100", "200"}, map[string][2]int{
		"100": {200, 80},
		"200": {800, 600},
	})

	id, w, h, ok := largestWindowForPID(stub, 12345, ":99")
	if !ok {
		t.Fatal("应该找到窗口")
	}
	if id != "200" {
		t.Fatalf("应该选中面积更大的窗口 200（800x600 > 200x80），实际选中 %q", id)
	}
	if w != 800 || h != 600 {
		t.Fatalf("应该顺带返回赢家窗口的尺寸 800x600，实际 %dx%d", w, h)
	}
}

func TestLargestWindowForPIDNoWindows(t *testing.T) {
	root := t.TempDir()
	stub := filepath.Join(root, "stub-xdotool-empty.sh")
	writeExecutable(t, stub, "#!/bin/sh\nexit 0\n") // search 不输出任何窗口 id

	_, _, _, ok := largestWindowForPID(stub, 12345, ":99")
	if ok {
		t.Fatal("没有窗口时应该返回 ok=false")
	}
}

func TestFitWindowOnlyResizesTheLargestWindow(t *testing.T) {
	root := t.TempDir()
	log := filepath.Join(root, "xdotool.log")
	stub, _ := writeGeometryStub(t, log, []string{"100", "200"}, map[string][2]int{
		"100": {200, 80},
		"200": {800, 600},
	})

	done := make(chan struct{})
	go func() {
		fitWindow(stub, os.Getpid(), ":99", 1920, 1080) // os.Getpid()：processAlive 检查用，测试进程自己必然存活
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(fitWindowMaxAttempts*fitWindowRetryDelay + 5*time.Second):
		t.Fatal("fitWindow 应该在窗口尺寸稳定后及时返回，而不是跑满整个预算")
	}

	content, err := os.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	logStr := string(content)
	if !strings.Contains(logStr, "windowmove 200 0 0") {
		t.Fatalf("应该 windowmove 面积更大的窗口 200，日志：%s", logStr)
	}
	if !strings.Contains(logStr, "windowsize 200 1920 1080") {
		t.Fatalf("应该 windowsize 面积更大的窗口 200，日志：%s", logStr)
	}
	if strings.Contains(logStr, "windowmove 100 ") || strings.Contains(logStr, "windowsize 100 ") {
		t.Fatalf("不应该对较小的提示窗口 100 做 resize，日志：%s", logStr)
	}
}

func TestFitWindowKeepsRealigningIfAppResetsSizeAfterFirstSuccess(t *testing.T) {
	root := t.TempDir()
	log := filepath.Join(root, "xdotool.log")
	stub, stateDir := writeGeometryStub(t, log, []string{"200"}, map[string][2]int{
		"200": {800, 600},
	})

	wrapper := filepath.Join(root, "wrapper.sh")
	writeExecutable(t, wrapper, `#!/bin/sh
COUNT_FILE="`+root+`/resize_count"
if [ "$1" = "windowsize" ]; then
  n=$(cat "$COUNT_FILE" 2>/dev/null || echo 0)
  n=$((n+1))
  echo "$n" > "$COUNT_FILE"
fi
`+stub+` "$@"
if [ "$1" = "windowsize" ] && [ "$n" = "1" ]; then
  sleep 0.1
  echo "WIDTH=800" > "`+stateDir+`/$2"
  echo "HEIGHT=600" >> "`+stateDir+`/$2"
fi
exit 0
`)

	done := make(chan struct{})
	go func() {
		fitWindow(wrapper, os.Getpid(), ":99", 1920, 1080)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(fitWindowMaxAttempts*fitWindowRetryDelay + 5*time.Second):
		t.Fatal("fitWindow 应该在重新对齐后收敛返回，而不是卡住")
	}

	content, err := os.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	resizeCount := strings.Count(string(content), "windowsize 200 1920 1080")
	if resizeCount < 2 {
		t.Fatalf("应用把窗口改回去后，fitWindow 应该重新 resize 至少一次，实际只 resize 了 %d 次，日志：%s", resizeCount, content)
	}
}

func TestFitWindowGivesUpWhenNoWindowEverAppears(t *testing.T) {
	root := t.TempDir()
	stub := filepath.Join(root, "stub-xdotool-never.sh")
	writeExecutable(t, stub, "#!/bin/sh\nexit 0\n")

	done := make(chan struct{})
	go func() {
		fitWindow(stub, os.Getpid(), ":99", 1920, 1080)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(fitWindowMaxAttempts*fitWindowRetryDelay + 5*time.Second):
		t.Fatal("fitWindow 应该在重试耗尽后返回，而不是卡住")
	}
}

// TestKillXvncProcessAndWaitForExitWaitsForZombieToBeReaped 真实存在的坑：
// Process.Kill() 只是发送 SIGKILL，不等进程真正退出；一个已经收到 SIGKILL
// 但还没被 wait() 收割的进程是僵尸态，此时 syscall.Kill(pid, 0)
// （processAlive 的判据）依然会成功。不依赖真实内核调度时序，自己控制"收割"
// 这一步发生的时机：故意延迟调用 cmd.Wait()，验证 killXvncProcessAndWaitForExit
// 会等到收割真的发生之后才返回。
func TestKillXvncProcessAndWaitForExitWaitsForZombieToBeReaped(t *testing.T) {
	origMaxAttempts := xvncShutdownWaitMaxAttempts.Load()
	origPollDelayNs := xvncShutdownWaitPollDelayNs.Load()
	xvncShutdownWaitMaxAttempts.Store(20)
	xvncShutdownWaitPollDelayNs.Store(int64(10 * time.Millisecond))
	t.Cleanup(func() {
		xvncShutdownWaitMaxAttempts.Store(origMaxAttempts)
		xvncShutdownWaitPollDelayNs.Store(origPollDelayNs)
	})

	cmd := exec.Command("sleep", "300")
	if err := cmd.Start(); err != nil {
		t.Fatalf("启动测试进程失败: %v", err)
	}
	pid := cmd.Process.Pid

	reapDelay := 150 * time.Millisecond
	go func() {
		time.Sleep(reapDelay)
		_ = cmd.Wait() // 故意延后收割，模拟真实存在的"僵尸态"窗口
	}()

	start := time.Now()
	killXvncProcessAndWaitForExit(cmd)
	elapsed := time.Since(start)

	if processAlive(pid) {
		t.Fatal("killXvncProcessAndWaitForExit 返回之后，旧进程不应该还能被判定为存活")
	}
	if elapsed < reapDelay {
		t.Fatalf(
			"killXvncProcessAndWaitForExit 应该真正等到进程被收割再返回，实际只等了 %v（预期至少 %v）",
			elapsed, reapDelay,
		)
	}
}

// TestFitWindowFindsWindowOwnedByDaemonizedChildProcess 真实存在的坑（Codex
// review 指出）：不少桌面启动器会 fork 出真正的 GUI 子进程后自己退出（正常的
// daemonizing 交接，见 launchWorker 里 processGroupAlive 那段注释），交接完成
// 后 fitWindow 收到的 pid 是已经退出的启动器本身，真正持有窗口的是同组的
// 子进程。这里用一个真实的 Setpgid 子进程模拟这个交接：启动器脚本后台起一个
// 长驻子进程后立刻退出，验证 fitWindow 拿着已退出的启动器 pid 调用时，仍然
// 能在同一进程组里找到子进程持有的窗口并完成 resize，而不是一上来就判定
// "目标已退出"直接返回。
func TestFitWindowFindsWindowOwnedByDaemonizedChildProcess(t *testing.T) {
	root := t.TempDir()
	pidFile := filepath.Join(root, "child.pid")
	launcher := filepath.Join(root, "launcher.sh")
	writeExecutable(t, launcher, "#!/bin/sh\n"+
		"sleep 300 &\n"+
		"echo $! > \""+pidFile+"\"\n"+
		"exit 0\n")

	cmd := exec.Command(launcher)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatalf("启动 launcher 失败: %v", err)
	}
	launcherPID := cmd.Process.Pid
	if err := cmd.Wait(); err != nil {
		t.Fatalf("launcher 应该正常退出（模拟 daemonizing 交接）: %v", err)
	}

	var childPIDRaw string
	if !waitUntil(t, 2*time.Second, func() bool {
		data, err := os.ReadFile(pidFile)
		if err != nil || len(strings.TrimSpace(string(data))) == 0 {
			return false
		}
		childPIDRaw = strings.TrimSpace(string(data))
		return true
	}) {
		t.Fatal("没能等到 launcher 写出子进程 pid")
	}
	if _, err := strconv.Atoi(childPIDRaw); err != nil {
		t.Fatalf("解析子进程 pid 失败: %v", err)
	}
	t.Cleanup(func() { _ = syscall.Kill(-launcherPID, syscall.SIGKILL) })
	if !processGroupAlive(launcherPID) {
		t.Fatal("子进程应该仍在启动器留下的进程组里存活，测试前置条件不成立")
	}

	log := filepath.Join(root, "xdotool.log")
	stub := filepath.Join(root, "stub-xdotool-daemonized.sh")
	// 只对真正的子进程 pid 有响应，对已退出的 launcher pid 搜索返回空——
	// 这样测试能证明 fitWindow 确实是按进程组里发现的子进程 pid 找到窗口的，
	// 不是碰巧一个忽略 pid 的桩糊弄过去的。
	writeExecutable(t, stub, "#!/bin/sh\n"+
		"echo \"$@\" >> \""+log+"\"\n"+
		"case \"$1\" in\n"+
		"  search)\n"+
		"    if [ \"$3\" = \""+childPIDRaw+"\" ]; then echo win1; fi\n"+
		"    ;;\n"+
		"  getwindowgeometry)\n"+
		"    echo WIDTH=1920\n"+
		"    echo HEIGHT=1080\n"+
		"    ;;\n"+
		"esac\n")

	done := make(chan struct{})
	go func() {
		fitWindow(stub, launcherPID, ":99", 1920, 1080)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(fitWindowMaxAttempts*fitWindowRetryDelay + 5*time.Second):
		t.Fatal("fitWindow 应该在找到 daemonizing 子进程的窗口后收敛返回，而不是卡住")
	}

	logContent, _ := os.ReadFile(log)
	if !strings.Contains(string(logContent), "search --pid "+childPIDRaw) {
		t.Fatalf("fitWindow 应该按进程组里发现的子进程 pid 搜索窗口，日志里没有找到对应调用: %s", logContent)
	}
}
