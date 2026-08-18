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

// TestLaunchTargetRejectsConcurrentLaunchWhileFirstInFlight 真实复现过的竞态：
// 当前没有目标在跑时，两个 /internal/launch 请求几乎同时到达——旧实现只在
// ensureXvnc/cmd.Start/两秒宽限期这段慢路径开始之前持锁判断了一下 current，
// 判断完就解锁，第二个请求趁着这个窗口也通过了同样的判断，两边各自真的拉起
// 一个进程，最后谁写 current 谁赢，另一个进程从此账不上（status 查不到、
// shutdown 杀不掉）。修复后第二个请求应该在这段窗口内被直接拒绝，不再重复
// 启动进程。
func TestLaunchTargetRejectsConcurrentLaunchWhileFirstInFlight(t *testing.T) {
	root := setupStubEnv(t)
	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\nsleep 300\n")

	type result struct {
		t   *target
		err error
	}
	first := make(chan result, 1)
	second := make(chan result, 1)

	go func() {
		tg, err := launchTarget(app, []string{"a"}, 800, 600)
		first <- result{tg, err}
	}()
	time.Sleep(5 * time.Millisecond) // 让第一个请求先进入慢路径（launching=true）再发第二个
	go func() {
		tg, err := launchTarget(app, []string{"a"}, 800, 600)
		second <- result{tg, err}
	}()

	r1 := <-first
	r2 := <-second

	if r1.err != nil {
		t.Fatalf("第一个 launch 应该成功: %v", r1.err)
	}
	if r2.err == nil {
		t.Fatal("第二个并发 launch（第一个还没落地 current）应该被拒绝，不该真的再拉起一个进程")
	}
	if !strings.Contains(r2.err.Error(), "正在处理中") {
		t.Fatalf("并发冲突错误信息不符合预期: %v", r2.err)
	}

	// 拒绝之后 launching 标记必须被清掉，不能卡死——第三个请求应该能正常复用
	// 已经在跑的目标（幂等），而不是继续被"正在处理中"挡住。
	t3, err := launchTarget(app, []string{"a"}, 800, 600)
	if err != nil {
		t.Fatalf("并发冲突结束后应该能正常复用已运行的目标: %v", err)
	}
	if t3.pid != r1.t.pid {
		t.Fatalf("应该幂等复用第一个目标，got pid %d want %d", t3.pid, r1.t.pid)
	}
}

// TestLaunchTargetCleansUpDisplayWhenTargetExitsOnItsOwn 真实复现过的资源泄漏：
// 目标应用宽限期后正常退出（不是被 shutdownTarget 主动杀掉），早期实现只清了
// current，Xvnc/websockify 留着继续跑——idleReaper 一看 targetRunning()==false
// 就整轮直接跳过，永远不会去收这两个孤儿进程，已经打开的镜像面板会一直连着
// 一块空桌面。验证目标自己退出之后 Xvnc 也被顺手关掉。
func TestLaunchTargetCleansUpDisplayWhenTargetExitsOnItsOwn(t *testing.T) {
	root := setupStubEnv(t)
	app := filepath.Join(root, "app.sh")
	// 比 launchGrace（测试环境里是 50ms）晚一点退出，确保先被判定为启动成功、
	// current 落地，之后再触发自己退出的清理路径。
	writeExecutable(t, app, "#!/bin/sh\nsleep 0.2\nexit 0\n")

	tg, err := launchTarget(app, nil, 800, 600)
	if err != nil {
		t.Fatalf("launchTarget 应该成功: %v", err)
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
		t.Fatal("目标应该已经自己退出、current 应该被清空")
	}

	xvncMu.Lock()
	stillHasXvnc := xvncCmd != nil
	xvncMu.Unlock()
	if stillHasXvnc {
		t.Fatal("目标自己退出后，Xvnc 应该被一并关掉，不能继续孤儿运行")
	}
}

// TestLaunchTargetRacingRelaunchDoesNotLoseNewDisplay 真实复现过的竞态：旧目标
// 自己退出的清理 goroutine，如果"清空 current"和"真正关掉 Xvnc/websockify"
// 之间有放锁的窗口，一个几乎同时到达的新 launch 会趁着这个窗口看到 Xvnc 还
// 活着、直接复用，把新目标记成 current；旧目标这边才姗姗来迟地把这块共享
// 显示器关掉——新目标记录着"在跑"，却连不上任何画面。cleanupDisplayHelpers
// 现在全程持有 targetMu、判断和关闭不可分割，验证紧跟着旧目标退出之后立刻
// 发起的新 launch，最终应该有一块真正可用（xvncCmd 非空）的显示器，而不是
// 被旧目标的收尾进程顺手带走。
func TestLaunchTargetRacingRelaunchDoesNotLoseNewDisplay(t *testing.T) {
	root := setupStubEnv(t)
	oldApp := filepath.Join(root, "old.sh")
	// 比 launchGrace 晚一点退出，确保先被判定为启动成功、current 落地。
	writeExecutable(t, oldApp, "#!/bin/sh\nsleep 0.08\nexit 0\n")
	newApp := filepath.Join(root, "new.sh")
	writeExecutable(t, newApp, "#!/bin/sh\nsleep 300\n")

	oldTarget, err := launchTarget(oldApp, nil, 800, 600)
	if err != nil {
		t.Fatalf("旧目标 launch 应该成功: %v", err)
	}

	// 紧贴着旧目标退出的时间点重复尝试 relaunch 新目标，尽量贴近真实竞态窗口
	// （不同 exec/args，旧目标还在时会被拒绝，属于正常预期，继续重试）。
	deadline := time.Now().Add(3 * time.Second)
	var newTarget *target
	for time.Now().Before(deadline) {
		newTarget, err = launchTarget(newApp, nil, 800, 600)
		if err == nil {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if err != nil {
		t.Fatalf("新目标最终应该 launch 成功: %v", err)
	}
	_ = oldTarget

	targetMu.Lock()
	isCurrent := current == newTarget
	targetMu.Unlock()
	if !isCurrent {
		t.Fatal("新目标应该是当前 current")
	}

	xvncMu.Lock()
	hasXvnc := xvncCmd != nil
	xvncMu.Unlock()
	if !hasXvnc {
		t.Fatal("新目标记成 current 之后，Xvnc 应该是活着、可用的，不能被旧目标的收尾进程顺手带走")
	}
}

// TestLaunchTargetResetsDisplayWhenReplacingDeadTargetWithDifferentSize 真实
// 存在的竞态（Codex review 指出）：旧目标自然退出后，它的收尾 goroutine 要等
// <-done 触发再抢 targetMu 去关 Xvnc；如果一次新的 launchTarget 请求刚好抢在
// 它前面拿到锁，会看到 current 已经不在跑，直接往下走——不主动关掉旧显示器的
// 话，下面 ensureXvnc 的"存活就跳过"逻辑会复用那块还没来得及关、仍然是旧
// 分辨率的 Xvnc。如果新请求带了不同的 width/height，新目标记录的分辨率和
// 实际显示器的分辨率就会对不上。不依赖真实定时器去撞这条竞态窗口（不可靠、
// 容易 flaky），直接摆出竞态会产生的那个中间状态——current 指向一个已确认
// 死掉的进程，Xvnc 仍按旧分辨率活着——验证 launchTarget 处理这个状态时会
// 主动重置显示器，让新分辨率真正生效。
func TestLaunchTargetResetsDisplayWhenReplacingDeadTargetWithDifferentSize(t *testing.T) {
	root := setupStubEnv(t)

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
		t.Fatalf("拉起旧显示器失败: %v", err)
	}
	deadCmd := exec.Command("true")
	if err := deadCmd.Run(); err != nil {
		t.Fatalf("跑 true 失败: %v", err)
	}
	targetMu.Lock()
	current = &target{exec: "/dead", cmd: deadCmd, pid: deadCmd.Process.Pid, width: 800, height: 600}
	targetMu.Unlock()

	newApp := filepath.Join(root, "new.sh")
	writeExecutable(t, newApp, "#!/bin/sh\nsleep 300\n")

	tg, err := launchTarget(newApp, nil, 1920, 1080)
	if err != nil {
		t.Fatalf("旧目标已死，新 launch 应该成功: %v", err)
	}
	if tg.width != 1920 || tg.height != 1080 {
		t.Fatalf("新目标应该记录这次请求的分辨率，got %dx%d", tg.width, tg.height)
	}

	content, err := os.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(content)), "\n")
	if len(lines) != 2 {
		t.Fatalf("Xvnc 应该被重新拉起一次（旧 800x600 + 新 1920x1080 各一条启动记录），实际记录了 %d 条：%q", len(lines), content)
	}
	if !strings.Contains(lines[1], "1920x1080") {
		t.Fatalf("重新拉起的 Xvnc 命令行应该带这次请求的分辨率 1920x1080，实际：%q", lines[1])
	}
}

// TestLaunchTargetFailsWhenXvncDiesDuringGracePeriod 真实存在的坑（Codex
// review 指出，紧接着上一轮"Xvnc 死了要收掉依赖它的 current"那个修复的漏网
// 窗口）：那个修复只处理"Xvnc 死的时候 current 已经指向一个目标"这种情况；
// 宽限期这两秒里，目标应用还没被记成 current（要等宽限期结束才赋值），如果
// Xvnc 恰好在这个窗口死掉，xvnc.go 的收尸 goroutine 看到 current==nil 会
// 直接跳过，什么都不做——宽限期结束后 launchTarget 完全不知道 Xvnc 已经死了，
// 照样把这个目标发布成 current，之后 idempotent 复用永远不会再检查 Xvnc 是否
// 存活，镜像永久卡在"记成在跑但连不上画面"的坏状态。验证宽限期内 Xvnc 意外
// 死掉时，launchTarget 会报错、不发布 current、依赖它的目标进程也会被杀掉。
func TestLaunchTargetFailsWhenXvncDiesDuringGracePeriod(t *testing.T) {
	root := setupStubEnv(t)
	launchGrace = 200 * time.Millisecond
	t.Cleanup(func() { launchGrace = 50 * time.Millisecond })

	app := filepath.Join(root, "app.sh")
	marker := filepath.Join(root, "app.marker")
	writeExecutable(t, app, "#!/bin/sh\n"+
		"while true; do date +%s%N > '"+marker+"'; sleep 0.02; done\n")

	// 宽限期中途（远小于 200ms 的宽限预算）直接杀掉底层 Xvnc 进程本身，模拟
	// "目标应用还没被记成 current 之前，Xvnc 自己意外死掉"这个窗口。
	go func() {
		time.Sleep(50 * time.Millisecond)
		xvncMu.Lock()
		xc := xvncCmd
		xvncMu.Unlock()
		if xc != nil && xc.Process != nil {
			_ = xc.Process.Kill()
		}
	}()

	if _, err := launchTarget(app, nil, 800, 600); err == nil {
		t.Fatal("Xvnc 在宽限期内意外死掉时，launchTarget 应该报错，不能把目标发布成 current")
	}

	targetMu.Lock()
	stillCurrent := current != nil
	targetMu.Unlock()
	if stillCurrent {
		t.Fatal("Xvnc 已经死了，不应该有任何目标被记成 current")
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

// TestShutdownTargetRacingRelaunchDoesNotLoseNewDisplay 同一个竞态的另一条
// 路径：shutdownTarget（idleReaper 空闲回收时调用）早期实现先清 current、放锁，
// 再在锁外杀进程/关显示器——放锁之后到真正关闭之间的窗口里，一个几乎同时
// 到达的新 launch 可能趁机看到 current 已经是 nil、Xvnc 还活着，直接复用把
// 新目标记成 current，shutdownTarget 这边才姗姗来迟地把这块共享显示器关掉。
// 验证紧贴着 shutdownTarget 调用之后立刻发起的新 launch，最终要么被正确拒绝
// （旧目标还没真正清掉），要么拿到一块真正可用的新显示器，不会出现"记成
// current 但连不上画面"的中间态。
func TestShutdownTargetRacingRelaunchDoesNotLoseNewDisplay(t *testing.T) {
	root := setupStubEnv(t)
	oldApp := filepath.Join(root, "old.sh")
	writeExecutable(t, oldApp, "#!/bin/sh\nsleep 300\n")
	newApp := filepath.Join(root, "new.sh")
	writeExecutable(t, newApp, "#!/bin/sh\nsleep 300\n")

	if _, err := launchTarget(oldApp, nil, 800, 600); err != nil {
		t.Fatalf("旧目标 launch 应该成功: %v", err)
	}

	go shutdownTarget()

	// 紧贴着 shutdownTarget 的时间点重复尝试 relaunch 新目标——旧目标还没真正
	// 被清掉时会被拒绝（正常预期，继续重试），最终应该成功。
	deadline := time.Now().Add(3 * time.Second)
	var newTarget *target
	var err error
	for time.Now().Before(deadline) {
		newTarget, err = launchTarget(newApp, nil, 800, 600)
		if err == nil {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if err != nil {
		t.Fatalf("新目标最终应该 launch 成功: %v", err)
	}

	targetMu.Lock()
	isCurrent := current == newTarget
	targetMu.Unlock()
	if !isCurrent {
		t.Fatal("新目标应该是当前 current")
	}

	xvncMu.Lock()
	hasXvnc := xvncCmd != nil
	xvncMu.Unlock()
	if !hasXvnc {
		t.Fatal("新目标记成 current 之后，Xvnc 应该是活着、可用的，不能被 shutdownTarget 的收尾进程顺手带走")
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

	// 再写一大段，已经到达 limit 之后的写入应该被完全丢弃、buf 内容不再增长。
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

// TestLaunchTargetBoundsStderrForLongRunningVerboseTarget 真实存在的坑（Codex
// review 指出）：目标应用一旦扛过宽限期就判定为启动成功，可能要跑一整个会话
// 那么久——早期实现用裸的 bytes.Buffer 接 stderr，os/exec 会把它写到 stderr
// 的所有内容持续拷贝进这个 buffer，直到进程退出才停。如果目标应用长期运行、
// stderr 比较啰嗦，这个 buffer 会随会话时长无限增长，把 appmirrord 自己的
// 内存占用拖爆，触发沙盒容器的内存限制/OOM，把镜像的应用和 appmirrord 自己
// 一起带走。验证一个扛过宽限期、之后持续往 stderr 写数据的目标，它的 stderr
// buffer 最终稳定在 stderrCaptureLimit 以内，不会随时间继续增长。
func TestLaunchTargetBoundsStderrForLongRunningVerboseTarget(t *testing.T) {
	root := setupStubEnv(t)
	app := filepath.Join(root, "verbose.sh")
	// 先扛过宽限期（50ms），之后持续往 stderr 写，模拟一个长期运行、日志比较
	// 啰嗦的 GUI 应用；总输出量（500 轮 × 100 字节 ≈ 50KB）远超 stderrCaptureLimit
	// （2000 字节）。
	writeExecutable(t, app, "#!/bin/sh\n"+
		"sleep 0.2\n"+
		"i=0\n"+
		"while [ $i -lt 500 ]; do\n"+
		"  echo \"0123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123\" >&2\n"+
		"  i=$((i+1))\n"+
		"done\n"+
		"sleep 300\n")

	tg, err := launchTarget(app, nil, 800, 600)
	if err != nil {
		t.Fatalf("launchTarget 应该成功: %v", err)
	}

	stderr, ok := tg.cmd.Stderr.(*boundedWriter)
	if !ok {
		t.Fatalf("cmd.Stderr 应该是 *boundedWriter，实际类型 %T", tg.cmd.Stderr)
	}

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

// TestLaunchTargetCleansUpDisplayWhenCommandFailsToStart 真实复现过的资源泄漏：
// 目标应用拉不起来（比如脚本 shebang 指向的解释器不存在，validateExec 只查
// 可执行位、查不出这种问题，要到真正 exec 才会暴露）时，ensureXvnc 已经成功
// 拉起的 Xvnc 早期实现完全没管——current 从未被置成非 nil，idleReaper 的
// targetRunning() 检查永远是 false，这个孤儿进程会在持久沙盒里一直跑到容器
// 销毁。验证 cmd.Start() 失败之后 Xvnc 也被顺手关掉。
func TestLaunchTargetCleansUpDisplayWhenCommandFailsToStart(t *testing.T) {
	root := setupStubEnv(t)
	app := filepath.Join(root, "bad-interpreter.sh")
	writeExecutable(t, app, "#!/nonexistent-interpreter-xyz\nexit 0\n")

	_, err := launchTarget(app, nil, 800, 600)
	if err == nil {
		t.Fatal("解释器不存在时 cmd.Start() 应该报错")
	}

	xvncMu.Lock()
	stillHasXvnc := xvncCmd != nil
	xvncMu.Unlock()
	if stillHasXvnc {
		t.Fatal("目标应用启动失败后，Xvnc 应该被一并关掉，不能继续孤儿运行")
	}
}

// TestLaunchTargetKillsProcessGroupWhenLauncherExitsDuringGrace 真实复现过的
// 另一半：不少桌面启动器（launcher）自己会先 fork 出真正的 GUI 子进程再退出，
// Setpgid 建的进程组不会因为这个直接子进程退出就跟着消失——子进程可能继续在
// 显示器上跑，但 current 从未被置成非 nil，status/shutdown 都够不着它。
// 验证宽限期内启动器退出时，它 fork 出来的子进程也会被杀掉。
func TestLaunchTargetKillsProcessGroupWhenLauncherExitsDuringGrace(t *testing.T) {
	root := setupStubEnv(t)
	app := filepath.Join(root, "launcher.sh")
	markerFile := filepath.Join(root, "child.marker")
	// launcher 自己立刻退出（在宽限期内），但先用 setsid+nohup 风格 fork 一个
	// 长期存活的子进程——子进程活着的证据是它能一直持续更新一个标记文件。
	// 子进程必须显式把 stdin/stdout/stderr 重定向掉（不能沿用父进程继承来的
	// 那几个 fd）：appmirrord 给 cmd.Stderr 挂了一个 *bytes.Buffer，Go 会为它
	// 建一条管道并起 goroutine 拷贝，cmd.Wait() 要等这条管道读到 EOF 才返回——
	// 如果子进程原样继承了这个管道的写端，哪怕父进程（launcher 本身）早就退出，
	// 只要这个长期存活的子进程还攥着这个 fd，管道就永远读不到 EOF，cmd.Wait()
	// 会一直卡住，宽限期的 select 只会走"超时=启动成功"分支，根本测不到这条
	// 竞态——真实踩过这个坑，第一版测试因为没重定向直接超时失败。
	writeExecutable(t, app, "#!/bin/sh\n"+
		"(while true; do date +%s > '"+markerFile+"'; sleep 0.05; done) </dev/null >/dev/null 2>&1 &\n"+
		"exit 0\n")

	_, err := launchTarget(app, nil, 800, 600)
	if err == nil {
		t.Fatal("launcher 在宽限期内退出应该报错")
	}

	// 等子进程真正被杀掉：标记文件应该在合理时间内停止更新。
	deadline := time.Now().Add(2 * time.Second)
	var lastMtime time.Time
	stableSince := time.Time{}
	for time.Now().Before(deadline) {
		info, statErr := os.Stat(markerFile)
		if statErr == nil {
			if !info.ModTime().Equal(lastMtime) {
				lastMtime = info.ModTime()
				stableSince = time.Now()
			} else if !stableSince.IsZero() && time.Since(stableSince) > 300*time.Millisecond {
				return // 标记文件已经停止更新超过 300ms，子进程确实被杀掉了
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("launcher 退出后，它 fork 出来的子进程应该被一并杀掉，但标记文件一直在更新")
}

// TestLaunchTargetKillsProcessGroupWhenLauncherExitsAfterGrace 上一个测试的另一半
// 场景（Codex review 指出）：启动器不是在宽限期内就退出，而是扛过宽限期（被
// 判定为启动成功、current 落地）之后才 fork 出真正的 GUI 子进程再退出——这时
// 走的是"目标自然退出"的清理路径（不是宽限期内失败那条），早期实现这条路径
// 只清 current、关 Xvnc/websockify，完全没杀进程组，子进程会一直留在这块虚拟
// 屏幕上跑，但已经查不到、杀不掉。验证启动器扛过宽限期之后才退出时，它 fork
// 出来的子进程也会被一并杀掉。
func TestLaunchTargetKillsProcessGroupWhenLauncherExitsAfterGrace(t *testing.T) {
	root := setupStubEnv(t)
	app := filepath.Join(root, "launcher.sh")
	markerFile := filepath.Join(root, "child.marker")
	// launcher 先 fork 一个长期存活的子进程，然后自己等到超过 launchGrace（测试
	// 环境里是 50ms）才退出，确保先被判定为启动成功、current 落地，之后才触发
	// 自然退出的清理路径。子进程同样要显式重定向 stdin/stdout/stderr，理由见
	// TestLaunchTargetKillsProcessGroupWhenLauncherExitsDuringGrace 顶部注释。
	writeExecutable(t, app, "#!/bin/sh\n"+
		"(while true; do date +%s > '"+markerFile+"'; sleep 0.05; done) </dev/null >/dev/null 2>&1 &\n"+
		"sleep 0.2\n"+
		"exit 0\n")

	tg, err := launchTarget(app, nil, 800, 600)
	if err != nil {
		t.Fatalf("launcher 扛过宽限期，launchTarget 应该成功: %v", err)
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

	// 等子进程真正被杀掉：标记文件应该在合理时间内停止更新。
	deadline = time.Now().Add(2 * time.Second)
	var lastMtime time.Time
	stableSince := time.Time{}
	for time.Now().Before(deadline) {
		info, statErr := os.Stat(markerFile)
		if statErr == nil {
			if !info.ModTime().Equal(lastMtime) {
				lastMtime = info.ModTime()
				stableSince = time.Now()
			} else if !stableSince.IsZero() && time.Since(stableSince) > 300*time.Millisecond {
				return // 标记文件已经停止更新超过 300ms，子进程确实被杀掉了
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("launcher 扛过宽限期后才 fork 子进程再退出，子进程应该被一并杀掉，但标记文件一直在更新")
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
