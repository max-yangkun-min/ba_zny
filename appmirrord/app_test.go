package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func writeExecutable(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o755); err != nil {
		t.Fatal(err)
	}
}

// setupStubEnv 把 appRoot/xvncBin/xdotoolBin/x11SockDir/launchGrace 换成测试用的
// 桩程序与临时目录，测试结束用 pkill -f <root> 清理本测试拉起的所有子进程
// （包括 launchWorker 内部起的 Xvnc/websockify/目标应用，它们全都是 root 下的
// 脚本，命令行里必然带 root 路径）——不直接读 actor 内部状态来清理，因为
// actor 是独立 goroutine，测试结束时它可能仍在处理消息，直接读它的 map 会有
// 数据竞争，pkill -f 只看进程表，不碰任何 Go 状态。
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

	t.Cleanup(func() { _ = exec.Command("pkill", "-9", "-f", root).Run() })
	return root
}

// newTestActor 构造一个独立的 daemonActor 并起 run() 循环，供测试直接往
// inbox 发消息驱动。max/displayBase/wsPortBase 由调用方按测试需要选——不
// 关心具体端口的测试用任意不为 0 的值即可（桩 Xvnc/websockify 都不真正监听
// 网络端口，display 号也只对应临时目录里的一个 socket 文件，测试之间用
// t.TempDir() 天然隔离，数值本身不重要）。
func newTestActor(t *testing.T, max, displayBase, wsPortBase int) *daemonActor {
	t.Helper()
	pool := newSlotPool(max, displayBase, wsPortBase)
	actor := newDaemonActor(pool)
	go actor.run()
	return actor
}

// testLaunch 往 actor.inbox 发一条 launchReq 并阻塞等待这一条的回复，是
// 旧代码里直接调用 launchTarget(...) 的等价替代——从测试视角看仍然是同步的
// （等到这次尝试真正完成，含宽限期/Xvnc/websockify 全部步骤），只是现在
// 内部走的是 actor 的异步消息流转。err 非 nil 时返回值里也带着同一个错误，
// 方便调用方直接用 %v 打印。
func testLaunch(t *testing.T, actor *daemonActor, sessionID, execPath string, args []string, width, height int) (launchReply, error) {
	t.Helper()
	reply := make(chan launchReply, 1)
	actor.inbox <- launchReq{sessionID: sessionID, exec: execPath, args: args, width: width, height: height, reply: reply}
	res := <-reply
	if res.err != nil {
		return res, res.err
	}
	return res, nil
}

func testStatus(t *testing.T, actor *daemonActor, sessionID string) statusReply {
	t.Helper()
	reply := make(chan statusReply, 1)
	actor.inbox <- statusReq{sessionID: sessionID, reply: reply}
	return <-reply
}

// runOnActor 把 fn 放到 actor 自己的 goroutine 里同步执行并等它跑完——白盒
// 测试需要直接读写 sessionState 未导出字段时统一走这个入口，不要从测试
// goroutine 直接触碰 actor.targets，那样会跟 actor 处理其它消息时的写入
// 产生数据竞争（-race 能抓到）。
func runOnActor(t *testing.T, actor *daemonActor, fn func(*daemonActor)) {
	t.Helper()
	done := make(chan struct{})
	actor.inbox <- testRunMsg{fn: fn, done: done}
	<-done
}

// waitUntil 轮询 cond 直到为真或超时，用于等待异步收尾（actor 处理 worker
// 回传消息、teardown worker 真正杀掉进程）完成，避免固定 sleep 猜时间。
func waitUntil(t *testing.T, timeout time.Duration, cond func() bool) bool {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return true
		}
		time.Sleep(20 * time.Millisecond)
	}
	return cond()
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

func TestLaunchIdempotentAndConflict(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 99, 16000)
	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\nsleep 300\n")

	r1, err := testLaunch(t, actor, "s1", app, []string{"a"}, 800, 600)
	if err != nil {
		t.Fatalf("首次 launch 应该成功: %v", err)
	}
	if r1.display == "" {
		t.Fatal("应该返回 display")
	}

	r2, err := testLaunch(t, actor, "s1", app, []string{"a"}, 800, 600)
	if err != nil {
		t.Fatalf("同 exec/args 重复 launch 应该幂等成功: %v", err)
	}
	if r2.display != r1.display {
		t.Fatalf("幂等 launch 不应该换一块显示器，got %q want %q", r2.display, r1.display)
	}
}

// TestLaunchIdempotentReplaySkipsExecValidation 真实存在的坑（Codex review
// 指出）：computer CLI 的交互动词（click/drag/type/screenshot...）不直接
// 转发给 appmirrord，而是先经 ensureAlive() 幂等重放一次 launch 确认存活、
// 拿到 display 号，再直连 X11——这意味着几乎每一次用户操作都会触发一次
// launch 请求。旧代码不管幂等命中与否，都会先同步跑一遍 validateExec
// （EvalSymlinks+Stat 两次系统调用），而且是在 actor 唯一的那个 goroutine
// 里做，其它所有 session 的 status/stream/launch 都会被这次系统调用挡住
// ——/opt/apps 这类挂载点一旦变慢/卡住，全体 session 遭殃，不只是发起这次
// 请求的这一个。验证：目标成功 launch 之后，把底层可执行文件删掉（模拟
// exec 校验必然会失败的状态），用完全相同的 session/exec/args/cwd 再
// launch 一次——如果命中的是幂等快路径（不重新校验），应该照样成功、拿到
// 同一块 display；如果代码退化回"每次都重新 validateExec"，这次重放会
// 因为文件已经不存在而失败，是能直接观测到的行为差异。
func TestLaunchIdempotentReplaySkipsExecValidation(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 100, 16010)
	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\nsleep 300\n")

	r1, err := testLaunch(t, actor, "s1", app, []string{"a"}, 800, 600)
	if err != nil {
		t.Fatalf("首次 launch 应该成功: %v", err)
	}

	if err := os.Remove(app); err != nil {
		t.Fatalf("删除可执行文件失败: %v", err)
	}

	r2, err := testLaunch(t, actor, "s1", app, []string{"a"}, 800, 600)
	if err != nil {
		t.Fatalf("底层文件已删除的情况下，同 exec/args 的幂等重放不该重新校验、也不该失败: %v", err)
	}
	if r2.display != r1.display {
		t.Fatalf("幂等重放不应该换一块显示器，got %q want %q", r2.display, r1.display)
	}
}

// TestLaunchDifferentArgsReplacesRunningTargetInPlace 深度 review 抓出来的
// 真实问题：同一 session、不同 args 但已有目标在跑时，早期实现直接拒绝
// （target_conflict）——真实使用中观察到这挡不住真实发生的事：agent 撞上
// 拒绝之后会自己想办法把旧目标进程杀掉（沙盒里它有 shell 权限），
// appmirrord 只是被动地对这次意外退出收尾，效果等同于换了一个，只是走的
// 是更糙的路径。改成不拒绝、直接换：先收掉旧目标，收完用同一个槽位启新的。
func TestLaunchDifferentArgsReplacesRunningTargetInPlace(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 100, 16010)

	pidFile := filepath.Join(root, "app.pid")
	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\necho $$ > \""+pidFile+"\"\nsleep 300\n")

	r1, err := testLaunch(t, actor, "s1", app, []string{"a"}, 800, 600)
	if err != nil {
		t.Fatalf("首次 launch 应该成功: %v", err)
	}
	oldPidBytes, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatalf("应该能读到旧目标的 pid: %v", err)
	}
	oldPid, err := strconv.Atoi(strings.TrimSpace(string(oldPidBytes)))
	if err != nil {
		t.Fatalf("旧 pid 解析失败: %v", err)
	}

	r2, err := testLaunch(t, actor, "s1", app, []string{"b"}, 800, 600)
	if err != nil {
		t.Fatalf("不同 args 时不应该被拒绝，应该自动换成新的: %v", err)
	}
	if r2.display != r1.display {
		t.Fatalf("换目标应该复用同一个槽位/display，got %q want %q", r2.display, r1.display)
	}
	status2 := testStatus(t, actor, "s1")
	if !status2.running {
		t.Fatal("换目标之后新的应该在跑")
	}
	if len(status2.args) != 1 || status2.args[0] != "b" {
		t.Fatalf("应该记录成新的 args，实际 %v", status2.args)
	}
	if processAlive(oldPid) {
		t.Fatalf("旧目标进程（pid %d）应该被真正杀掉，不应该继续存活", oldPid)
	}
}

// asAPIError 是测试用的轻量 errors.As 替代——launchReply.err 已经是 *apiError
// 具体类型，不需要 errors.As 那套接口匹配机制，直接类型断言即可。
func asAPIError(err error, out **apiError) bool {
	ae, ok := err.(*apiError)
	if !ok {
		return false
	}
	*out = ae
	return true
}

// TestLaunchRejectsConcurrentLaunchWhileFirstInFlight 真实复现过的竞态（旧
// 场景：TestLaunchTargetRejectsConcurrentLaunchWhileFirstInFlight）：当前没有
// 目标在跑时，两个 /internal/launch 请求几乎同时到达——旧实现里第二个请求
// 会趁窗口也真的拉起一份进程。新模型下 actor 串行处理消息，同一 session 处于
// phaseLaunching 时收到的第二个 launchReq 必须立即拿到 launch_in_progress，
// 不阻塞等第一个完成、也不会重复拉起进程。
func TestLaunchRejectsConcurrentLaunchWhileFirstInFlight(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 99, 16001)
	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\nsleep 300\n")

	type result struct {
		r   launchReply
		err error
	}
	first := make(chan result, 1)
	second := make(chan result, 1)

	go func() {
		r, err := testLaunch(t, actor, "s1", app, []string{"a"}, 800, 600)
		first <- result{r, err}
	}()
	time.Sleep(5 * time.Millisecond) // 让第一个请求先进入 phaseLaunching 再发第二个
	go func() {
		r, err := testLaunch(t, actor, "s1", app, []string{"a"}, 800, 600)
		second <- result{r, err}
	}()

	r1 := <-first
	r2 := <-second

	if r1.err != nil {
		t.Fatalf("第一个 launch 应该成功: %v", r1.err)
	}
	if r2.err == nil {
		t.Fatal("第二个并发 launch（第一个还没落地）应该被拒绝，不该真的再拉起一个进程")
	}
	var apiErr *apiError
	if !asAPIError(r2.err, &apiErr) || apiErr.Code != "launch_in_progress" || !apiErr.Retryable {
		t.Fatalf("并发冲突应该是 retryable 的 launch_in_progress: %v", r2.err)
	}

	// 拒绝之后应该能正常复用已经在跑的目标（幂等），不能卡死。
	r3, err := testLaunch(t, actor, "s1", app, []string{"a"}, 800, 600)
	if err != nil {
		t.Fatalf("并发冲突结束后应该能正常复用已运行的目标: %v", err)
	}
	if r3.display != r1.r.display {
		t.Fatalf("应该幂等复用第一个目标，got %q want %q", r3.display, r1.r.display)
	}
}

// TestLaunchCleansUpDisplayWhenTargetExitsOnItsOwn 真实复现过的资源泄漏（旧
// TestLaunchSetsTargetWorkingDirectoryFromRequestCwd 真实存在的坑（Codex
// review 指出）：appmirrord 是常驻进程，同一个持久沙盒容器会被多个不同
// session 复用。旧实现从不设置 cmd.Dir，目标进程默认继承 appmirrord 自己
// 启动那一刻的 cwd（某个更早、可能完全不相关的 session 的工作目录）——
// 用相对路径读写文件的目标程序（真实撞过：AFSIM 的想定/回放文件）会读写
// 到错误 session 的工作区。验证 launchReq.cwd 真的被用来设置目标进程的
// 工作目录：起一个把自己 $PWD 写进标记文件的假应用，检查标记文件内容
// 就是请求里指定的 cwd，不是 appmirrord 进程自己的 cwd。
func TestLaunchSetsTargetWorkingDirectoryFromRequestCwd(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 99, 16009)

	app := filepath.Join(root, "app.sh")
	markerFile := filepath.Join(root, "pwd.marker")
	writeExecutable(t, app, "#!/bin/sh\npwd > '"+markerFile+"'\nsleep 300\n")

	otherSessionCwd := t.TempDir()

	reply := make(chan launchReply, 1)
	actor.inbox <- launchReq{
		sessionID: "s1", exec: app, width: 800, height: 600,
		cwd: otherSessionCwd, reply: reply,
	}
	res := <-reply
	if res.err != nil {
		t.Fatalf("launch 应该成功: %v", res.err)
	}

	ok := waitUntil(t, 2*time.Second, func() bool {
		data, err := os.ReadFile(markerFile)
		return err == nil && len(data) > 0
	})
	if !ok {
		t.Fatal("标记文件应该已经被目标进程写出来")
	}

	got := strings.TrimSpace(readFile(t, markerFile))
	want := otherSessionCwd
	// macOS 上 t.TempDir() 可能带 /private 前缀的符号链接，Linux CI 不会；
	// 用 EvalSymlinks 规整两边再比较，避免因为链接展开方式不同误判。
	if resolved, err := filepath.EvalSymlinks(want); err == nil {
		want = resolved
	}
	if gotResolved, err := filepath.EvalSymlinks(got); err == nil {
		got = gotResolved
	}
	if got != want {
		t.Fatalf("目标进程的工作目录应该是请求里指定的 cwd，实际 pwd=%q，期望=%q", got, want)
	}
}

func readFile(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读取 %s 失败: %v", path, err)
	}
	return string(data)
}

// 场景：TestLaunchTargetCleansUpDisplayWhenTargetExitsOnItsOwn）：目标应用宽限
// 期后正常退出，Xvnc/websockify 不能留成孤儿。新模型下这条清理路径是 actor
// 收到 targetExitedMsg 后触发 beginTeardown，最终整个 session 从 targets 里
// 消失、status 变成未运行。
func TestLaunchCleansUpDisplayWhenTargetExitsOnItsOwn(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 99, 16002)
	app := filepath.Join(root, "app.sh")
	// 比 launchGrace（测试环境里是 50ms）晚一点退出，确保先被判定为启动成功，
	// 之后再触发自己退出的清理路径。
	writeExecutable(t, app, "#!/bin/sh\nsleep 0.2\nexit 0\n")

	if _, err := testLaunch(t, actor, "s1", app, nil, 800, 600); err != nil {
		t.Fatalf("launch 应该成功: %v", err)
	}

	ok := waitUntil(t, 3*time.Second, func() bool {
		return !testStatus(t, actor, "s1").running
	})
	if !ok {
		t.Fatal("目标应该已经自己退出、status 应该变成未运行")
	}

	// session 完全从 actor 状态里消失（teardown 走完），不是卡在某个中间态。
	ok = waitUntil(t, 2*time.Second, func() bool {
		var exists bool
		runOnActor(t, actor, func(a *daemonActor) { _, exists = a.targets["s1"] })
		return !exists
	})
	if !ok {
		t.Fatal("目标自己退出后，session 应该被完整回收（不留在 targets 里），不能继续孤儿运行")
	}
}

// TestLaunchFailsWhenXvncDiesDuringGracePeriod 真实存在的坑（旧场景：
// TestLaunchTargetFailsWhenXvncDiesDuringGracePeriod）：宽限期内 Xvnc 意外死掉
// 时，不能把目标发布成 running；依赖它的目标进程本身也要被杀掉。
func TestLaunchFailsWhenXvncDiesDuringGracePeriod(t *testing.T) {
	root := setupStubEnv(t)
	origGrace := launchGrace
	launchGrace = 200 * time.Millisecond
	t.Cleanup(func() { launchGrace = origGrace })

	// 记录本次拉起的 Xvnc pid，供下面的 goroutine 在宽限期中途杀掉它——
	// 新模型里 display 号从池子分配，测试提前知道 slot 0 对应 displayBase。
	displayBase := 199
	actor := newTestActor(t, 4, displayBase, 16003)

	xvncPidFile := filepath.Join(root, "xvnc.pid")
	stubXvnc := filepath.Join(root, "stub-xvnc-record-pid.sh")
	writeExecutable(t, stubXvnc, `#!/bin/sh
echo $$ > "`+xvncPidFile+`"
mkdir -p "$STUB_X11_DIR"
touch "$STUB_X11_DIR/X${1#:}"
sleep 300
`)
	xvncBin = stubXvnc

	app := filepath.Join(root, "app.sh")
	marker := filepath.Join(root, "app.marker")
	writeExecutable(t, app, "#!/bin/sh\n"+
		"while true; do date +%s%N > '"+marker+"'; sleep 0.02; done\n")

	go func() {
		// 宽限期中途（远小于 200ms 的宽限预算）直接杀掉 Xvnc 进程本身，模拟
		// "目标应用还没被记成 running 之前，Xvnc 自己意外死掉"这个窗口。
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			if b, err := os.ReadFile(xvncPidFile); err == nil && len(b) > 0 {
				pid := strings.TrimSpace(string(b))
				_ = exec.Command("kill", "-9", pid).Run()
				return
			}
			time.Sleep(5 * time.Millisecond)
		}
	}()

	if _, err := testLaunch(t, actor, "s1", app, nil, 800, 600); err == nil {
		t.Fatal("Xvnc 在宽限期内意外死掉时，launch 应该报错，不能发布成 running")
	}

	if testStatus(t, actor, "s1").running {
		t.Fatal("Xvnc 已经死了，不应该有任何目标记成 running")
	}

	// 依赖这块死掉显示器的目标进程本身也应该被一并杀掉，不能留成孤儿——
	// 标记文件应该在合理时间内停止更新。
	deadline := time.Now().Add(2 * time.Second)
	var lastMtime time.Time
	stableSince := time.Time{}
	for time.Now().Before(deadline) {
		info, statErr := os.Stat(marker)
		if statErr == nil {
			if !info.ModTime().Equal(lastMtime) {
				lastMtime = info.ModTime()
				stableSince = time.Now()
			} else if !stableSince.IsZero() && time.Since(stableSince) > 300*time.Millisecond {
				return
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("Xvnc 死掉导致 launch 失败后，依赖它的目标进程也应该被杀掉，但标记文件一直在更新")
}

// TestLaunchRejectsUnreasonablyLargeResolution 真实存在的坑（Codex review
// 指出）：宽高直接透传给 Xvnc，没有上限校验——agent 手滑传错一个数量级（比如
// --width 30000 --height 30000）会让 Xvnc 尝试分配以 GB 计的帧缓冲，在内存
// 有限的沙盒里直接把用户正在跑的其它工作一起 OOM 掉，而不是拿到一个可恢复的
// 校验错误。验证超过上限时直接拒绝、不去尝试拉起 Xvnc。
func TestLaunchRejectsUnreasonablyLargeResolution(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 99, 16010)
	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\nsleep 300\n")

	_, err := testLaunch(t, actor, "s1", app, nil, 30000, 30000)
	if err == nil {
		t.Fatal("超大分辨率应该被拒绝，不该真的去拉起 Xvnc")
	}
	var apiErr *apiError
	if !errors.As(err, &apiErr) || apiErr.Code != "invalid_request" {
		t.Fatalf("应该是结构化的 invalid_request 错误，实际: %v", err)
	}

	if testStatus(t, actor, "s1").running {
		t.Fatal("被拒绝的 launch 不该留下任何 running 状态")
	}
}

func TestLaunchImmediateExitReported(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 99, 16004)
	app := filepath.Join(root, "boom.sh")
	writeExecutable(t, app, "#!/bin/sh\necho boom-stderr >&2\nexit 1\n")

	_, err := testLaunch(t, actor, "s1", app, nil, 800, 600)
	if err == nil {
		t.Fatal("立刻退出的目标应该报错")
	}
	if !strings.Contains(err.Error(), "随即退出") {
		t.Fatalf("错误信息应该说明是启动后随即退出: %v", err)
	}
	if !strings.Contains(err.Error(), "boom-stderr") {
		t.Fatalf("宽限期内失败的诊断信息应该带上目标应用写到 stderr 的内容: %v", err)
	}
}

// TestBoundedWriterCapsRetainedBytes boundedWriter 单独测：无论调用方（这里是
// os/exec 内部拷贝 stderr 管道的 goroutine）写多少次、每次写多少字节，实际
// 保留的字节数都不能超过 limit；同时每次 Write 都要如实返回写入长度（不能让
// 调用方把"内容被丢弃"误判成"写入失败"，那样会让 io.Copy 提前中断，反过来
// 卡住目标进程自己的 stderr 管道写端）。
func TestBoundedWriterCapsRetainedBytes(t *testing.T) {
	w := &boundedWriter{limit: 10}

	n, err := w.Write([]byte("0123456789ABCDEF")) // 16 字节，超过 limit
	if err != nil {
		t.Fatalf("Write 不应该返回错误: %v", err)
	}
	if n != 16 {
		t.Fatalf("Write 应该如实返回写入长度 16（即使超过 limit 被截断），实际返回 %d", n)
	}
	if w.Len() != 10 {
		t.Fatalf("实际保留字节数应该被 limit 卡在 10，实际 %d", w.Len())
	}
	if w.String() != "0123456789" {
		t.Fatalf("保留的应该是前 10 字节，实际 %q", w.String())
	}

	n, err = w.Write([]byte(strings.Repeat("X", 1000)))
	if err != nil {
		t.Fatalf("Write 不应该返回错误: %v", err)
	}
	if n != 1000 {
		t.Fatalf("Write 应该如实返回写入长度 1000，实际返回 %d", n)
	}
	if w.Len() != 10 {
		t.Fatalf("已经到达 limit 之后再写，保留字节数不应该继续增长，实际 %d", w.Len())
	}
}

// TestLaunchBoundsStderrForLongRunningVerboseTarget 真实存在的坑（旧场景：
// TestLaunchTargetBoundsStderrForLongRunningVerboseTarget）：目标应用一旦扛过
// 宽限期就判定为启动成功，可能要跑一整个会话那么久，stderr 必须被卡在
// stderrCaptureLimit 以内，不能随会话时长无限增长。这条测试通过白盒读取
// actor 内部 sessionState.cmd.Stderr 来验证——同包测试可以直接访问未导出
// 字段，读取发生在 launch 已经成功返回之后，此时 launchWorker 早已把 cmd
// 交给 applyLaunchResult 写进 sessionState，不存在跟 launchWorker 本身的
// 数据竞争（cmd 这个指针值此后不会再被任何 goroutine 改写，只有它内部的
// boundedWriter 会被并发写入/读取，而 boundedWriter 自己已经加了锁）。
func TestLaunchBoundsStderrForLongRunningVerboseTarget(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 99, 16005)
	app := filepath.Join(root, "verbose.sh")
	writeExecutable(t, app, "#!/bin/sh\n"+
		"sleep 0.2\n"+
		"i=0\n"+
		"while [ $i -lt 500 ]; do\n"+
		"  echo \"0123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123\" >&2\n"+
		"  i=$((i+1))\n"+
		"done\n"+
		"sleep 300\n")

	if _, err := testLaunch(t, actor, "s1", app, nil, 800, 600); err != nil {
		t.Fatalf("launch 应该成功: %v", err)
	}

	var stderr *boundedWriter
	runOnActor(t, actor, func(a *daemonActor) {
		s := a.targets["s1"]
		w, ok := s.cmd.Stderr.(*boundedWriter)
		if !ok {
			t.Fatalf("cmd.Stderr 应该是 *boundedWriter，实际类型 %T", s.cmd.Stderr)
		}
		stderr = w
	})

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) && stderr.Len() < stderrCaptureLimit {
		time.Sleep(20 * time.Millisecond)
	}

	if stderr.Len() > stderrCaptureLimit {
		t.Fatalf(
			"目标应用写了约 50KB 到 stderr，保留的字节数应该被卡在 stderrCaptureLimit(%d) 以内，实际 %d",
			stderrCaptureLimit, stderr.Len(),
		)
	}
}

// TestLaunchCleansUpDisplayWhenCommandFailsToStart 真实复现过的资源泄漏（旧
// 场景：TestLaunchTargetCleansUpDisplayWhenCommandFailsToStart）：目标应用
// 拉不起来时，已经成功拉起的 Xvnc 不能留成孤儿。
func TestLaunchCleansUpDisplayWhenCommandFailsToStart(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 99, 16006)
	app := filepath.Join(root, "bad-interpreter.sh")
	writeExecutable(t, app, "#!/nonexistent-interpreter-xyz\nexit 0\n")

	_, err := testLaunch(t, actor, "s1", app, nil, 800, 600)
	if err == nil {
		t.Fatal("解释器不存在时 cmd.Start() 应该报错")
	}

	if testStatus(t, actor, "s1").running {
		t.Fatal("目标应用启动失败后不应该记成 running")
	}
}

// TestLaunchSucceedsWhenLauncherForksAndExitsDuringGrace 真实存在的坑
// （Codex review 指出）：不少桌面启动器会在宽限期内就先 fork 出真正的 GUI
// 子进程、自己随即退出——这是正常的交接，不是失败。旧实现只要直接子进程一
// 退出就判失败、杀掉整个进程组，连刚交接成功的子进程也杀了。现在这种场景
// 应该判定 launch 成功，子进程留在原地继续跑，status 也要报告 running。
func TestLaunchSucceedsWhenLauncherForksAndExitsDuringGrace(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 99, 16007)
	app := filepath.Join(root, "launcher.sh")
	markerFile := filepath.Join(root, "child.marker")
	writeExecutable(t, app, "#!/bin/sh\n"+
		"(while true; do date +%s > '"+markerFile+"'; sleep 0.05; done) </dev/null >/dev/null 2>&1 &\n"+
		"exit 0\n")

	if _, err := testLaunch(t, actor, "s1", app, nil, 800, 600); err != nil {
		t.Fatalf("启动器在宽限期内 fork 子进程后退出，launch 应该判定成功: %v", err)
	}
	killLingeringSessionProcessGroup(t, actor, "s1")

	if !testStatus(t, actor, "s1").running {
		t.Fatal("进程组里 fork 出来的子进程还活着，status 应该报告 running")
	}

	assertMarkerFileStillAdvancing(t, markerFile)
}

// TestLaunchSucceedsWhenLauncherForksAndExitsAfterGrace 上一个测试的另一半
// 场景：启动器扛过宽限期（判定为启动成功）之后才 fork 出真正的 GUI 子进程
// 再退出——直接子进程的退出交给 handleTargetExited 收尾，同样要先看进程组
// 是否还有人活着，不能因为"已经过了宽限期"就换一套判定标准；子进程应该
// 继续跑，status 应该一直报告 running，不能被当成"目标自然退出"回收掉。
func TestLaunchSucceedsWhenLauncherForksAndExitsAfterGrace(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 99, 16008)
	app := filepath.Join(root, "launcher.sh")
	markerFile := filepath.Join(root, "child.marker")
	writeExecutable(t, app, "#!/bin/sh\n"+
		"(while true; do date +%s > '"+markerFile+"'; sleep 0.05; done) </dev/null >/dev/null 2>&1 &\n"+
		"sleep 0.2\n"+
		"exit 0\n")

	if _, err := testLaunch(t, actor, "s1", app, nil, 800, 600); err != nil {
		t.Fatalf("launcher 扛过宽限期，launch 应该成功: %v", err)
	}
	killLingeringSessionProcessGroup(t, actor, "s1")

	// 给直接子进程（launcher 自己）足够时间在宽限期之后自然退出、走完
	// handleTargetExited 的收尾判断。
	time.Sleep(500 * time.Millisecond)

	if !testStatus(t, actor, "s1").running {
		t.Fatal("launcher 扛过宽限期后才 fork 子进程再退出，进程组里子进程还活着，status 不该变成 not running")
	}

	assertMarkerFileStillAdvancing(t, markerFile)
}

// killLingeringSessionProcessGroup 这两个测试验证的就是"子进程被 fork 出来后
// 存活、不受直接子进程退出影响"，测试本身结束时不会有任何自动机制去收拾这个
// 还活着的进程组（真实场景里要么用户主动关掉、要么下次 launch 换目标时才会
// 被替换掉）——测试跑完自己善后，不然 -count>1 反复跑会越攒越多孤儿循环。
func killLingeringSessionProcessGroup(t *testing.T, actor *daemonActor, sessionID string) {
	t.Helper()
	t.Cleanup(func() {
		var pid int
		runOnActor(t, actor, func(a *daemonActor) {
			if s := a.targets[sessionID]; s != nil && s.cmd != nil && s.cmd.Process != nil {
				pid = s.cmd.Process.Pid
			}
		})
		if pid > 0 {
			_ = syscall.Kill(-pid, syscall.SIGKILL)
		}
	})
}

// assertMarkerFileStillAdvancing 断言标记文件的 mtime 在等待期间继续前进——
// 证明写它的后台循环（daemonizing 启动器 fork 出来的"真正 GUI 进程"替身）
// 还活着，没有被连带误杀。
func assertMarkerFileStillAdvancing(t *testing.T, markerFile string) {
	t.Helper()
	ok := waitUntil(t, 1*time.Second, func() bool {
		_, err := os.Stat(markerFile)
		return err == nil
	})
	if !ok {
		t.Fatal("标记文件应该已经被子进程创建")
	}
	before, err := os.Stat(markerFile)
	if err != nil {
		t.Fatalf("标记文件应该存在: %v", err)
	}
	time.Sleep(300 * time.Millisecond)
	after, err := os.Stat(markerFile)
	if err != nil {
		t.Fatalf("标记文件应该仍然存在: %v", err)
	}
	if !after.ModTime().After(before.ModTime()) {
		t.Fatal("子进程应该还活着、持续更新标记文件，但文件没有变化——被误杀了")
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

// TestLaunchKillsXvncWhenSocketHealthCheckFailsDuringGrace 真实存在的坑
// （Codex review 指出）：xvncAliveFor 同时查 socket 文件和进程存活，任一为假
// 就判定"不健康"。宽限期结束时这项复查失败，之前只杀了目标进程，没有一并
// 收 Xvnc——如果 Xvnc 进程本身其实还活着，只是它的 socket 文件被外部删掉了
// （沙盒内代码误删 /tmp/.X11-unix/X<display> 这类场景），这个真实存活的
// Xvnc 会带着它的 display/RFB 端口变成孤儿，池子里这个槽位却已经被释放，
// 下一个 launch 分到同一个 display 时会撞车。验证：宽限期内删掉 socket 文件
// （不杀 Xvnc 进程本身），launch 应该失败，且 Xvnc 进程本身也应该被杀掉，
// 不能留成孤儿。
func TestLaunchKillsXvncWhenSocketHealthCheckFailsDuringGrace(t *testing.T) {
	root := setupStubEnv(t)
	origGrace := launchGrace
	launchGrace = 300 * time.Millisecond
	t.Cleanup(func() { launchGrace = origGrace })

	displayBase := 205
	actor := newTestActor(t, 4, displayBase, 16005)

	xvncPidFile := filepath.Join(root, "xvnc.pid")
	stubXvnc := filepath.Join(root, "stub-xvnc-record-pid.sh")
	writeExecutable(t, stubXvnc, `#!/bin/sh
echo $$ > "`+xvncPidFile+`"
mkdir -p "$STUB_X11_DIR"
touch "$STUB_X11_DIR/X${1#:}"
sleep 300
`)
	xvncBin = stubXvnc

	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\nsleep 300\n")

	socketPath := x11SocketPath(strconv.Itoa(displayBase))
	go func() {
		// 宽限期中途只删 socket 文件，不碰 Xvnc 进程本身——模拟"进程还活着，
		// 探活判据（socket 文件）先失效"这个真实场景，跟旁边那条直接杀掉
		// 整个进程的测试（TestLaunchFailsWhenXvncDiesDuringGracePeriod）
		// 区分开。
		//
		// 不能一看到 socket 出现就立刻删——那会跟 startXvnc 自己的就绪轮询
		// （xvncReadyPollDelay=100ms 一轮）竞争，可能在 startXvnc 还没来得及
		// 探测到 socket 存在、判定"启动成功"之前就被删掉，那样命中的是
		// startXvnc 自己的启动超时失败路径（它内部本来就会自己收拾），不是
		// 这里要验证的"宽限期内启动已经成功、之后 socket 才消失"这条路径。
		// 等 xvnc pid 文件出现（进程已经起来，startXvnc 大概率已经在这之后
		// 的第一轮检查里就判定成功）之后，再等一段安全余量，确保这个删除
		// 发生在 startXvnc 成功返回之后、宽限期结束之前。
		if _, err := waitForFileContent(t, xvncPidFile, 2*time.Second); err != nil {
			return
		}
		time.Sleep(150 * time.Millisecond)
		_ = os.Remove(socketPath)
	}()

	if _, err := testLaunch(t, actor, "s1", app, nil, 800, 600); err == nil {
		t.Fatal("Xvnc 探活失败（socket 文件消失）时，launch 应该报错，不能发布成 running")
	}

	xvncPidRaw, err := waitForFileContent(t, xvncPidFile, 2*time.Second)
	if err != nil {
		t.Fatalf("没能读到 Xvnc pid: %v", err)
	}
	xvncPid, err := strconv.Atoi(strings.TrimSpace(xvncPidRaw))
	if err != nil {
		t.Fatalf("解析 Xvnc pid 失败: %v", err)
	}

	if !waitUntil(t, 2*time.Second, func() bool { return !processAlive(xvncPid) }) {
		t.Fatal("socket 探活失败导致 launch 失败后，Xvnc 进程本身也应该被杀掉，" +
			"不能留成孤儿一直占着 display/端口")
	}
}

// waitForFileContent 轮询等文件出现且非空，返回其内容。
func waitForFileContent(t *testing.T, path string, timeout time.Duration) (string, error) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if b, err := os.ReadFile(path); err == nil && len(b) > 0 {
			return string(b), nil
		}
		time.Sleep(5 * time.Millisecond)
	}
	return "", fmt.Errorf("等待文件 %s 出现内容超时", path)
}

// TestLaunchDifferentCwdReplacesRunningTargetInPlace 真实存在的坑（Codex
// review 指出）：同一 session、完全相同的 exec/args 但从不同目录发起两次
// launch，之前的幂等判断只比较 exec/args，会把第二次直接当成"跟现有目标是
// 同一个"，原样返回旧 display——目标进程其实还在第一次那个 cwd 下跑，用
// 相对路径读写文件时读写的是第一次那个目录的文件，不是这次真正想要的
// 目录（比如 `app -- scenario.txt` 先在 case-a 目录跑一次，切到 case-b
// 目录用同样的命令再跑一次，agent 以为在操作 case-b 的想定，实际操作的
// 还是 case-a 的）。验证：exec/args 不变、只有 cwd 变了，也应该跟"不同
// args"一样触发换目标——杀掉旧进程、新进程真的跑在新的 cwd 下。
func TestLaunchDifferentCwdReplacesRunningTargetInPlace(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 220, 16020)

	pidFile := filepath.Join(root, "app.pid")
	markerFile := filepath.Join(root, "pwd.marker")
	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\necho $$ > \""+pidFile+"\"\npwd > \""+markerFile+"\"\nsleep 300\n")

	cwdA := t.TempDir()
	cwdB := t.TempDir()

	launch := func(cwd string) (launchReply, error) {
		reply := make(chan launchReply, 1)
		actor.inbox <- launchReq{sessionID: "s1", exec: app, width: 800, height: 600, cwd: cwd, reply: reply}
		res := <-reply
		if res.err != nil {
			return res, res.err
		}
		return res, nil
	}

	r1, err := launch(cwdA)
	if err != nil {
		t.Fatalf("首次 launch（cwd=%s）应该成功: %v", cwdA, err)
	}
	if !waitUntil(t, 2*time.Second, func() bool {
		data, err := os.ReadFile(pidFile)
		return err == nil && len(data) > 0
	}) {
		t.Fatal("应该能读到旧目标的 pid 文件")
	}
	oldPidBytes, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatalf("读旧 pid 失败: %v", err)
	}
	oldPid, err := strconv.Atoi(strings.TrimSpace(string(oldPidBytes)))
	if err != nil {
		t.Fatalf("旧 pid 解析失败: %v", err)
	}

	r2, err := launch(cwdB)
	if err != nil {
		t.Fatalf("exec/args 不变、只有 cwd 变了时不应该被当成幂等直接复用，应该自动换成新的: %v", err)
	}
	if r2.display != r1.display {
		t.Fatalf("换目标应该复用同一个槽位/display，got %q want %q", r2.display, r1.display)
	}
	if !waitUntil(t, 2*time.Second, func() bool { return !processAlive(oldPid) }) {
		t.Fatalf("旧目标进程（pid %d，cwd=%s）应该被真正杀掉，不应该继续在旧目录下存活", oldPid, cwdA)
	}

	if !waitUntil(t, 2*time.Second, func() bool {
		got := strings.TrimSpace(readFile(t, markerFile))
		resolved, err := filepath.EvalSymlinks(cwdB)
		if err != nil {
			resolved = cwdB
		}
		if gotResolved, err := filepath.EvalSymlinks(got); err == nil {
			got = gotResolved
		}
		return got == resolved
	}) {
		t.Fatalf("新目标进程应该真的跑在新的 cwd（%s）下，不是旧的 cwd（%s）", cwdB, cwdA)
	}
}
