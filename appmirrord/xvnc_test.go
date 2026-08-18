package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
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

// TestEnsureXvncClearsStaleHandleAfterReadyTimeout 真实复现过的坑：Xtigervnc
// 进程拉起来了，但迟迟没建出 X11 socket（比如启动卡住/依赖缺失），第一次
// ensureXvnc 等满预算后返回超时错误——早期实现这时候 xvncCmd 仍然指向这个
// 卡住的进程。下一次 ensureXvnc 的双检（xvncCmd != nil && xvncCmd.Process !=
// nil）只看"有没有进程 handle"，不看 socket 是否真的就绪，会误判"已经在跑"
// 直接放行，导致目标应用被拉起去连一块从来没真正就绪过的显示器。验证：
// 超时之后 xvncCmd 应该被清空，且换一个正常能建出 socket 的 xvncBin 后，
// 下一次 ensureXvnc 应该真正重新尝试拉起并成功，而不是被卡住的旧状态挡住。
func TestEnsureXvncClearsStaleHandleAfterReadyTimeout(t *testing.T) {
	setupStubEnv(t)
	xvncReadyMaxAttempts = 3
	xvncReadyPollDelay = 10 * time.Millisecond
	t.Cleanup(func() {
		xvncReadyMaxAttempts = 50
		xvncReadyPollDelay = 100 * time.Millisecond
	})

	root := t.TempDir()
	stuckXvnc := filepath.Join(root, "stub-xvnc-stuck.sh")
	// 拉起来但故意永远不建 socket，模拟启动卡住。
	writeExecutable(t, stuckXvnc, "#!/bin/sh\nsleep 300\n")
	xvncBin = stuckXvnc

	if err := ensureXvnc(800, 600); err == nil {
		t.Fatal("socket 一直不就绪时，ensureXvnc 应该返回超时错误")
	}

	xvncMu.Lock()
	stale := xvncCmd
	xvncMu.Unlock()
	if stale != nil {
		t.Fatal("超时之后 xvncCmd 应该被清空，不能留着一个卡住的旧进程 handle")
	}

	// 换一个正常的桩，验证下一次 ensureXvnc 真的会重新尝试拉起，而不是被
	// 上面清理不干净的旧状态挡住、误判"已经在跑"直接放行。
	workingXvnc := filepath.Join(root, "stub-xvnc-working.sh")
	writeExecutable(t, workingXvnc, "#!/bin/sh\nmkdir -p \"$STUB_X11_DIR\"\ntouch \"$STUB_X11_DIR/X${1#:}\"\nsleep 300\n")
	xvncBin = workingXvnc

	if err := ensureXvnc(800, 600); err != nil {
		t.Fatalf("换成正常的桩之后，ensureXvnc 应该能重新拉起成功: %v", err)
	}
}

// TestEnsureXvncBindsToLoopbackOnly 真实的跨用户隔离缺口（Codex review 指出）：
// -SecurityTypes None 关掉了 VNC 密码认证，这个决策成立的前提是 RFB 端口本身
// 不可能被 appmirrord/server 鉴权代理以外的人直接连上——但 Xtigervnc 默认监听
// 所有网络接口，容器走 bridge 网络时，同宿主机上另一个用户的沙盒容器能直接拿
// 目标容器 IP 连 RFB 端口，绕过鉴权代理围观/操控画面。验证拉起 Xvnc 的命令行
// 里带上了 -localhost，把 RFB 端口收紧到只接受回环连接。
func TestEnsureXvncBindsToLoopbackOnly(t *testing.T) {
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

	if err := ensureXvnc(800, 600); err != nil {
		t.Fatalf("ensureXvnc 应该成功: %v", err)
	}

	content, err := os.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(content), "-localhost") {
		t.Fatalf("Xvnc 启动命令行必须带 -localhost，把未鉴权的 RFB 端口收紧到回环，实际命令行：%s", content)
	}
}

// TestEnsureXvncIgnoresStaleSocketFileFromPreviousProcess 真实存在的坑（Codex
// review 指出）：SIGKILL（不管是 shutdownXvnc 主动杀、还是上面就绪超时那段
// 清理、或者进程自己被系统 OOM killer 杀掉）都不会给旧的 Xtigervnc 机会清理
// 自己创建的 X11 unix socket 文件——路径名在进程被强杀之后依然留在文件系统
// 上。就绪判据如果只看这个路径存不存在，会把上一个已经死掉的进程留下的陈旧
// 路径误判成"这次新起的进程已经就绪"，直接放行——目标应用连上去发现根本
// 没有进程在监听（ECONNREFUSED），紧接着启动失败。不依赖真的先拉起再杀一个
// 进程，直接手工摆出"陈旧 socket 文件已经存在"这个残留状态更直接：新桩故意
// 永远不创建自己的 socket，模拟"新进程卡住"；如果就绪判据被陈旧路径骗过去，
// 会在第一次循环就直接返回成功，验证修复之后应该正确超时报错。
func TestEnsureXvncIgnoresStaleSocketFileFromPreviousProcess(t *testing.T) {
	root := setupStubEnv(t)
	xvncReadyMaxAttempts = 3
	xvncReadyPollDelay = 10 * time.Millisecond
	t.Cleanup(func() {
		xvncReadyMaxAttempts = 50
		xvncReadyPollDelay = 100 * time.Millisecond
	})

	if err := os.WriteFile(x11SocketPath(), nil, 0o644); err != nil {
		t.Fatal(err)
	}

	stuckXvnc := filepath.Join(root, "stub-xvnc-stuck.sh")
	writeExecutable(t, stuckXvnc, "#!/bin/sh\nsleep 300\n")
	xvncBin = stuckXvnc

	if err := ensureXvnc(800, 600); err == nil {
		t.Fatal("陈旧 socket 文件不应该被当成新进程已经就绪的证据——新进程从来没建过自己的 socket，应该超时报错")
	}
}

// TestXvncDeathTearsDownStuckTarget 真实存在的坑（Codex review 指出）：Xvnc
// 如果崩溃、或者被系统 OOM killer 杀掉（不经过 shutdownXvnc/shutdownTarget
// 这些"顺带清 current"的正常路径），依赖它的目标应用即使还活着，也已经没有
// 显示器可用了。不清掉 current 的话：同一条 exec/args 的下一次 launch 直接
// 复用这条"看起来在跑"的旧记录，根本不会重新拉起显示器；不同 exec/args 的
// 请求会被"已有其他目标在运行"拒绝；/health 也会一直汇报 running:true——
// 镜像永久卡死。验证 Xvnc 被意外杀掉之后，依赖它的目标会被一并收掉（current
// 清空、目标进程本身也被杀），不会卡在这个坏状态里。
func TestXvncDeathTearsDownStuckTarget(t *testing.T) {
	root := setupStubEnv(t)
	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\nsleep 300\n")

	tg, err := launchTarget(app, nil, 800, 600)
	if err != nil {
		t.Fatalf("launchTarget 应该成功: %v", err)
	}

	xvncMu.Lock()
	xc := xvncCmd
	xvncMu.Unlock()
	if xc == nil || xc.Process == nil {
		t.Fatal("Xvnc 应该已经在跑")
	}
	// 直接杀掉底层 Xvnc 进程本身，不经过 shutdownXvnc/shutdownTarget——模拟
	// Xvnc 自己崩溃或者被系统 OOM killer 杀掉这种不受 appmirrord 控制的意外
	// 退出。
	if err := xc.Process.Kill(); err != nil {
		t.Fatalf("杀 Xvnc 失败: %v", err)
	}

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		targetMu.Lock()
		stillCurrent := current == tg
		targetMu.Unlock()
		if !stillCurrent {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}

	targetMu.Lock()
	stillCurrent := current == tg
	targetMu.Unlock()
	if stillCurrent {
		t.Fatal("Xvnc 死了之后，还在依赖它的目标应该被一并收掉，不能继续记成 current")
	}

	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && processAlive(tg.pid) {
		time.Sleep(20 * time.Millisecond)
	}
	if processAlive(tg.pid) {
		t.Fatal("Xvnc 死了之后，依赖它的目标进程也应该被一并杀掉，不能留着孤儿进程")
	}
}

func TestLargestWindowForPIDPicksBiggerArea(t *testing.T) {
	root := t.TempDir()
	log := filepath.Join(root, "xdotool.log")
	// 一个 200x80 的小提示窗口 + 一个 800x600 的主窗口——面积上后者远大于前者。
	stub, _ := writeGeometryStub(t, log, []string{"100", "200"}, map[string][2]int{
		"100": {200, 80},
		"200": {800, 600},
	})

	id, ok := largestWindowForPID(stub, 12345)
	if !ok {
		t.Fatal("应该找到窗口")
	}
	if id != "200" {
		t.Fatalf("应该选中面积更大的窗口 200（800x600 > 200x80），实际选中 %q", id)
	}
}

func TestLargestWindowForPIDNoWindows(t *testing.T) {
	root := t.TempDir()
	stub := filepath.Join(root, "stub-xdotool-empty.sh")
	writeExecutable(t, stub, "#!/bin/sh\nexit 0\n") // search 不输出任何窗口 id

	_, ok := largestWindowForPID(stub, 12345)
	if ok {
		t.Fatal("没有窗口时应该返回 ok=false")
	}
}

func TestFitWindowOnlyResizesTheLargestWindow(t *testing.T) {
	// 真实复现过的 bug：早期实现对 search --pid 匹配到的所有窗口发同一条
	// windowmove/windowsize 链式命令，把一个小提示窗口也撑成了目标分辨率，
	// 真正的主窗口反而没处理成功。这条测试验证修复后只精确处理面积最大的
	// 那一个窗口，不碰其余的；用有状态桩，resize 后 geometry 真的变成目标
	// 尺寸，fitWindow 应该在连续确认稳定后返回。
	root := t.TempDir()
	log := filepath.Join(root, "xdotool.log")
	stub, _ := writeGeometryStub(t, log, []string{"100", "200"}, map[string][2]int{
		"100": {200, 80},
		"200": {800, 600},
	})

	done := make(chan struct{})
	go func() {
		fitWindow(stub, os.Getpid(), 1920, 1080) // os.Getpid()：processAlive 检查用，测试进程自己必然存活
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
	// 真实复现过的二次竞态：第一次 windowsize 命令返回成功，但应用自己的初始化
	// 逻辑随后又把窗口尺寸改回了默认值——早期实现"resize 命令一返回 nil 就收工"
	// 完全没扛住这种情况。这条测试模拟"resize 生效一轮后又被自动重置回旧尺寸"，
	// 验证 fitWindow 会重新对齐，不会因为第一次看起来成功了就提前放弃。
	root := t.TempDir()
	log := filepath.Join(root, "xdotool.log")
	stub, stateDir := writeGeometryStub(t, log, []string{"200"}, map[string][2]int{
		"200": {800, 600},
	})

	// 包一层：第 1 次 windowsize 调用后，紧接着模拟"应用把它自己改回 800x600"
	// （直接覆盖状态文件，路径必须是 writeGeometryStub 实际用的 stateDir——
	// 早期版本这里手滑拼了外层 root 下一个不存在的 state/ 目录，回滚静默失败，
	// 测试看似通过但根本没测到"重新对齐"这条路径，改用返回值而不是手拼路径）。
	// 第 2 次以后的 windowsize 才真正让它稳定在目标尺寸。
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
		fitWindow(wrapper, os.Getpid(), 1920, 1080)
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
	// search 永远查不到窗口（比如目标应用启动失败、从未创建任何窗口）时，
	// fitWindow 应该在重试耗尽后老老实实返回，不能卡死或 panic——它是
	// best-effort，失败不影响 launch 本身成功。
	root := t.TempDir()
	stub := filepath.Join(root, "stub-xdotool-never.sh")
	writeExecutable(t, stub, "#!/bin/sh\nexit 0\n")

	done := make(chan struct{})
	go func() {
		fitWindow(stub, os.Getpid(), 1920, 1080)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(fitWindowMaxAttempts*fitWindowRetryDelay + 5*time.Second):
		t.Fatal("fitWindow 应该在重试耗尽后返回，而不是卡住")
	}
}

// TestKillXvncProcessAndWaitForExitWaitsForZombieToBeReaped 真实存在的坑
// （Codex review 指出）：Process.Kill() 只是发送 SIGKILL，不等进程真正退出；
// 一个已经收到 SIGKILL 但还没被 wait() 收割的进程是僵尸态，此时
// syscall.Kill(pid, 0)（processAlive 的判据）依然会成功——如果紧跟着立刻在
// 同一个 display 号上拉起替代实例，新进程可能撞见旧进程还没让出的 RFB 端口/
// X11 socket/锁文件直接启动失败。这里不依赖真实内核调度的时序（不可控、
// 容易 flaky），而是自己控制"收割"这一步发生的时机：故意延迟调用
// cmd.Wait()，模拟"SIGKILL 已经发出，但这个 PID 还没真正从进程表消失"这个
// 真实存在的窗口，验证 killXvncProcessAndWaitForExit 会等到收割真的发生
// 之后才返回，而不是发完信号就不管了。
func TestKillXvncProcessAndWaitForExitWaitsForZombieToBeReaped(t *testing.T) {
	origMaxAttempts := xvncShutdownWaitMaxAttempts
	origPollDelay := xvncShutdownWaitPollDelay
	xvncShutdownWaitMaxAttempts = 20
	xvncShutdownWaitPollDelay = 10 * time.Millisecond
	t.Cleanup(func() {
		xvncShutdownWaitMaxAttempts = origMaxAttempts
		xvncShutdownWaitPollDelay = origPollDelay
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
