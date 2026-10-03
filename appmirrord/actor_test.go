package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// TestActorConcurrentStreamInfoDoesNotDoubleSpawnWebsockify 真实竞态（深度
// review 抓出来的、这次重写自己引入的 bug）：两个 /stream 请求前后脚到达
// 同一个 session、都撞见 websockifyCmd 已死时，如果 handleStreamInfo 不挡，
// 会各自起一个 worker 去 startWebsockify，绑同一个 wsPort/rfbPort——先绑定
// 成功那个进程从此没人引用，变成占着端口不放的孤儿，直到进程自己退出。
//
// 验证策略是排队而不是拒绝第二个（同样是深度 review 抓出来的：拒绝这个
// 模式适合 handleLaunch，因为它的调用方 computer CLI 自己有一套认
// launch_in_progress 语义的重试循环；handleStreamInfo 的调用方是前端
// noVNC 的通用重连逻辑，不认识这套语义，拒绝只会让它按自己的指数退避
// 节奏重连，把本来几百毫秒就能等到的结果拖成秒级、还伴随可见的画面
// 闪烁）——两个请求最终都应该拿到同一个 websockifyPort 的成功结果，
// websockify 桩程序全程只应该被调用一次。
func TestActorConcurrentStreamInfoDoesNotDoubleSpawnWebsockify(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 180, 16420)

	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\nsleep 300\n")
	logFile := setupWebsockifyStub(t, root)

	if _, err := testLaunch(t, actor, "s1", app, nil, 800, 600); err != nil {
		t.Fatalf("launch 应该成功: %v", err)
	}

	reply1 := make(chan streamInfoReply, 1)
	reply2 := make(chan streamInfoReply, 1)
	actor.inbox <- streamInfoReq{sessionID: "s1", reply: reply1}
	actor.inbox <- streamInfoReq{sessionID: "s1", reply: reply2}

	res1 := <-reply1
	res2 := <-reply2

	if res1.err != nil {
		t.Fatalf("第一个请求应该成功: %+v", res1.err)
	}
	if res2.err != nil {
		t.Fatalf("第二个请求排队之后也应该成功，不该被拒绝: %+v", res2.err)
	}
	if res1.websockifyPort != res2.websockifyPort {
		t.Fatalf("两个请求应该拿到同一个 websockifyPort，实际 res1=%q res2=%q",
			res1.websockifyPort, res2.websockifyPort)
	}

	calls, err := os.ReadFile(logFile)
	if err != nil {
		t.Fatalf("桩程序应该被调用过: %v", err)
	}
	if lines := strings.Count(strings.TrimSpace(string(calls)), "\n") + 1; lines != 1 {
		t.Fatalf("websockify 应该只被起过一次，实际调用了 %d 次:\n%s", lines, calls)
	}
}

// TestActorTeardownDuringPendingStreamInfoResolvesWaiters 验证
// beginTeardown 会立刻打发掉还在排队等 websockify 重启结果的
// /stream 请求，不会让它们永远卡在等 reply 上——session 被回收
// （这里用 idle 回收触发）发生在 handleStreamInfo 排队之后、
// handleWebsockifyRestarted 真正处理完之前这个时间窗口内。
func TestActorTeardownDuringPendingStreamInfoResolvesWaiters(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 190, 16430)

	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\nsleep 300\n")

	// websockify 桩程序睡足够久，保证 startWebsockify 还没跑完时
	// beginTeardown 就已经触发。
	logFile := filepath.Join(root, "websockify-calls.log")
	stub := filepath.Join(root, "stub-websockify-slow.sh")
	writeExecutable(t, stub, "#!/bin/sh\necho \"$@\" >> \""+logFile+"\"\nsleep 300\n")
	websockifyBin = stub

	if _, err := testLaunch(t, actor, "s1", app, nil, 800, 600); err != nil {
		t.Fatalf("launch 应该成功: %v", err)
	}

	reply := make(chan streamInfoReply, 1)
	actor.inbox <- streamInfoReq{sessionID: "s1", reply: reply}

	// 直接在 actor 自己的 goroutine 里同步触发回收，不等真实的 idle tick。
	runOnActor(t, actor, func(a *daemonActor) {
		s := a.targets["s1"]
		if s == nil {
			t.Fatal("session 应该存在")
		}
		a.beginTeardown(s, true, true, true)
	})

	select {
	case res := <-reply:
		if res.err == nil {
			t.Fatal("session 正在被回收，排队的请求应该收到错误，不应该成功")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("session 被回收时，排队等待的 /stream 请求应该立刻被打发掉，不该永远卡住")
	}
}

func TestActorTwoSessionsIndependentDisplays(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 160, 16400)

	appA := filepath.Join(root, "app-a.sh")
	writeExecutable(t, appA, "#!/bin/sh\nsleep 300\n")
	appB := filepath.Join(root, "app-b.sh")
	writeExecutable(t, appB, "#!/bin/sh\nsleep 300\n")

	type result struct {
		r   launchReply
		err error
	}
	ra := make(chan result, 1)
	rb := make(chan result, 1)
	go func() {
		r, err := testLaunch(t, actor, "a", appA, nil, 800, 600)
		ra <- result{r, err}
	}()
	go func() {
		r, err := testLaunch(t, actor, "b", appB, nil, 1024, 768)
		rb <- result{r, err}
	}()

	resA := <-ra
	resB := <-rb
	if resA.err != nil {
		t.Fatalf("session a launch 应该成功: %v", resA.err)
	}
	if resB.err != nil {
		t.Fatalf("session b launch 应该成功: %v", resB.err)
	}
	if resA.r.display == resB.r.display {
		t.Fatalf("两个 session 应该拿到不同的 display，实际都是 %q", resA.r.display)
	}
}

// TestActorShutdownKillsAllManagedProcessGroups 真实存在的坑（Codex review
// 指出）：appmirrord 二进制升级时，宿主机侧只是把这个进程本身杀掉、换上新
// 二进制重新起——新起的 actor 对旧 actor 管过的目标/Xvnc/websockify 进程
// 一无所知，这些子进程各自 Setpgid 独立成组，不会因为 appmirrord 自己被杀
// 就跟着退出，会变成孤儿一直占着 display/端口，下次 launch 在同一个
// display 上撞车。验证 shutdownMsg 会把所有 session（不止一个）当前持有的
// 目标和 Xvnc 进程组都收拾掉。
func TestActorShutdownKillsAllManagedProcessGroups(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 190, 16420)

	appA := filepath.Join(root, "app-a.sh")
	writeExecutable(t, appA, "#!/bin/sh\nsleep 300\n")
	appB := filepath.Join(root, "app-b.sh")
	writeExecutable(t, appB, "#!/bin/sh\nsleep 300\n")

	if _, err := testLaunch(t, actor, "a", appA, nil, 800, 600); err != nil {
		t.Fatalf("session a launch 应该成功: %v", err)
	}
	if _, err := testLaunch(t, actor, "b", appB, nil, 800, 600); err != nil {
		t.Fatalf("session b launch 应该成功: %v", err)
	}

	var targetPidA, xvncPidA, targetPidB, xvncPidB int
	runOnActor(t, actor, func(a *daemonActor) {
		targetPidA = a.targets["a"].cmd.Process.Pid
		xvncPidA = a.targets["a"].xvncCmd.Process.Pid
		targetPidB = a.targets["b"].cmd.Process.Pid
		xvncPidB = a.targets["b"].xvncCmd.Process.Pid
	})
	for _, pid := range []int{targetPidA, xvncPidA, targetPidB, xvncPidB} {
		if !processAlive(pid) {
			t.Fatalf("pid %d 关闭前应该还活着", pid)
		}
	}

	done := make(chan struct{})
	actor.inbox <- shutdownMsg{done: done}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("shutdownMsg 应该很快完成，不该超时")
	}

	for _, pid := range []int{targetPidA, xvncPidA, targetPidB, xvncPidB} {
		ok := waitUntil(t, 2*time.Second, func() bool { return !processAlive(pid) })
		if !ok {
			t.Fatalf("pid %d 应该被 shutdownMsg 杀掉，但还活着——升级重启后会变成孤儿、跟新进程撞车", pid)
		}
	}
}

// TestActorShutdownWaitsForXvncToActuallyExitBeforeAcknowledging 真实存在
// 的坑（Codex review 指出）：handleShutdown 遍历 a.targets 里已经在跑
// （已经并入 sessionState，不是还在 launchWorker 里的在途尝试）的会话，
// 之前只是给 Xvnc 发一次 SIGKILL 就算完事，不像别处所有杀 Xvnc 的地方
// 那样调 killXvncProcessAndWaitForExit 真正等它被收割——SIGKILL 投递和
// 内核真正回收该进程（含它占用的 RFB 端口/X11 socket）之间有一段短暂
// 窗口，紧跟着 close(m.done) 就可能让 main() 走到 os.Exit，appmirrord
// 二进制升级换上来的新进程可能在旧 Xvnc 还没真正让出端口时就抢着 bind
// 到同一个 display，直接启动失败。验证：用一个故意延后收割（模拟真实
// 存在的僵尸态窗口）的假 Xvnc 进程，shutdownMsg 的 done 必须等到这个
// 进程真正被收割之后才关闭，不能提前确认完成——同款技巧见
// xvnc_test.go 的 TestKillXvncProcessAndWaitForExitWaitsForZombieToBeReaped。
func TestActorShutdownWaitsForXvncToActuallyExitBeforeAcknowledging(t *testing.T) {
	actor := newTestActor(t, 4, 250, 16600)
	origMaxAttempts, origPollDelayNs := xvncShutdownWaitMaxAttempts.Load(), xvncShutdownWaitPollDelayNs.Load()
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

	// 直接把这个会话构造成"已经并入 sessionState、正在跑"的状态，不需要
	// 走完整的 launchWorker 流程——handleShutdown 的这段收尾只关心
	// a.targets 里已经登记的 xvncCmd，不关心它是怎么落地的。
	runOnActor(t, actor, func(a *daemonActor) {
		a.targets["s1"] = &sessionState{sessionID: "s1", phase: phaseRunning, slot: -1, xvncCmd: cmd}
	})

	start := time.Now()
	done := make(chan struct{})
	actor.inbox <- shutdownMsg{done: done}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("shutdownMsg 应该能完成，不该超时")
	}
	elapsed := time.Since(start)

	if processAlive(pid) {
		t.Fatal("shutdownMsg 完成之后，Xvnc 进程不应该还能被判定为存活——" +
			"下次在同一个 display 上 launch 可能撞见端口还没真正释放")
	}
	if elapsed < reapDelay {
		t.Fatalf("shutdownMsg 应该真正等到 Xvnc 进程被收割之后才确认完成，"+
			"实际只等了 %v（预期至少 %v）", elapsed, reapDelay)
	}
}

// TestActorSessionAXvncDeathDoesNotAffectSessionB 是这次重写要验证的核心
// 正确性：两个 session 都在跑时，A 的 Xvnc 意外死掉，只能牵连 A 自己——B
// 的目标进程、display、状态必须完全不受影响。旧的单目标模型下这个问题根本
// 不存在（只有一个目标），是这次引入多 session 支持之后才需要专门保证的
// 隔离性；新模型靠 generation+phase 天然做到（A 的 xvncExitedMsg 只会命中
// A 的 sessionState，不会碰 B 的）。
func TestActorSessionAXvncDeathDoesNotAffectSessionB(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 170, 16410)

	xvncPidFileFor := func(name string) string { return filepath.Join(root, name+".xvnc.pid") }
	stubXvnc := filepath.Join(root, "stub-xvnc-record-pid.sh")
	writeExecutable(t, stubXvnc, `#!/bin/sh
DISP="${1#:}"
echo $$ > "`+root+`/xvnc-$DISP.pid"
mkdir -p "$STUB_X11_DIR"
touch "$STUB_X11_DIR/X$DISP"
sleep 300
`)
	xvncBin = stubXvnc
	_ = xvncPidFileFor

	appA := filepath.Join(root, "app-a.sh")
	writeExecutable(t, appA, "#!/bin/sh\nsleep 300\n")
	appB := filepath.Join(root, "app-b.sh")
	writeExecutable(t, appB, "#!/bin/sh\nsleep 300\n")

	rA, err := testLaunch(t, actor, "a", appA, nil, 800, 600)
	if err != nil {
		t.Fatalf("session a launch 应该成功: %v", err)
	}
	rB, err := testLaunch(t, actor, "b", appB, nil, 800, 600)
	if err != nil {
		t.Fatalf("session b launch 应该成功: %v", err)
	}

	displayA := strings.TrimPrefix(rA.display, ":")
	pidFileA := filepath.Join(root, "xvnc-"+displayA+".pid")
	pidBytes, err := os.ReadFile(pidFileA)
	if err != nil {
		t.Fatalf("应该能读到 session a 的 Xvnc pid: %v", err)
	}
	xvncPidA := strings.TrimSpace(string(pidBytes))

	// 只杀 session a 的 Xvnc。
	if err := exec.Command("kill", "-9", xvncPidA).Run(); err != nil {
		t.Fatalf("杀 session a 的 Xvnc 失败: %v", err)
	}

	ok := waitUntil(t, 3*time.Second, func() bool {
		return !testStatus(t, actor, "a").running
	})
	if !ok {
		t.Fatal("session a 的 Xvnc 死了之后，session a 应该被回收（status 变成未运行）")
	}

	// session b 全程不受影响：仍然 running，display 不变。
	statusB := testStatus(t, actor, "b")
	if !statusB.running {
		t.Fatal("session a 的 Xvnc 死亡不应该牵连 session b，session b 应该仍在运行")
	}
	if statusB.display != rB.display {
		t.Fatalf("session b 的 display 不应该变化: 原 %q 现 %q", rB.display, statusB.display)
	}
}

// TestActorXvncDeathTearsDownDependentTarget 单 session 场景（旧场景：
// xvnc_test.go 的 TestXvncDeathTearsDownStuckTarget）：Xvnc 崩溃或者被系统
// OOM killer 杀掉时，依赖它的目标应用即使还活着，也要被一并收掉，不能卡在
// "记成 running 但连不上画面"的坏状态。
func TestActorXvncDeathTearsDownDependentTarget(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 180, 16420)

	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\nsleep 300\n")

	if _, err := testLaunch(t, actor, "s1", app, nil, 800, 600); err != nil {
		t.Fatalf("launch 应该成功: %v", err)
	}

	var xvncPID, targetPID int
	runOnActor(t, actor, func(a *daemonActor) {
		s := a.targets["s1"]
		if s == nil || s.xvncCmd == nil || s.xvncCmd.Process == nil {
			t.Fatal("Xvnc 应该已经在跑")
		}
		xvncPID = s.xvncCmd.Process.Pid
		targetPID = s.cmd.Process.Pid
	})

	if err := exec.Command("kill", "-9", strconv.Itoa(xvncPID)).Run(); err != nil {
		t.Fatalf("杀 Xvnc 失败: %v", err)
	}

	ok := waitUntil(t, 3*time.Second, func() bool { return !testStatus(t, actor, "s1").running })
	if !ok {
		t.Fatal("Xvnc 死了之后，还在依赖它的目标应该被一并收掉，status 应该变成未运行")
	}

	ok = waitUntil(t, 2*time.Second, func() bool { return !processAlive(targetPID) })
	if !ok {
		t.Fatal("Xvnc 死了之后，依赖它的目标进程也应该被一并杀掉，不能留成孤儿")
	}
}

// TestActorStaleWorkerCompletionIgnoredAfterGenerationBump 验证 generation
// 计数器确实能挡住"迟到"的 worker 完成消息：直接往 inbox 塞一条 generation
// 落后（0，任何真实 launch 至少是 1）的 launchWorkerDone，不应该覆盖或
// 污染当前状态。
func TestActorStaleWorkerCompletionIgnoredAfterGenerationBump(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 190, 16430)

	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\nsleep 300\n")

	r1, err := testLaunch(t, actor, "s1", app, nil, 800, 600)
	if err != nil {
		t.Fatalf("launch 应该成功: %v", err)
	}

	// 塞一条 generation=0（必然落后于任何真实成功过的尝试）的迟到完成消息，
	// 且故意带一个不同的分辨率——如果没被正确丢弃，会污染当前状态。
	stale := launchWorkerDone{
		sessionID: "s1", generation: 0,
		resolvedExec: app, width: 1, height: 1,
	}
	actor.inbox <- stale

	// inbox 是单一 FIFO 队列，紧跟着发一条同步的 testRunMsg 就足以确保上面
	// 这条 stale 消息已经被处理完，不需要额外等待。
	runOnActor(t, actor, func(a *daemonActor) {})

	got := testStatus(t, actor, "s1")
	if got.display != r1.display || got.width != r1.width || got.height != r1.height {
		t.Fatalf("迟到的过期完成消息不应该污染当前状态: 原 %+v 现 %+v", r1, got)
	}
}

// TestActorIdleReapOnlyAffectsExpiredSessions 两个 session 都在运行，只把
// 其中一个的 lastBusyMs 拨过期，发一次 idleTickMsg，应该只有它被回收——
// 替代旧代码全局唯一的 atomic lastBusy（要么全体存活要么全体回收）。
func TestActorIdleReapOnlyAffectsExpiredSessions(t *testing.T) {
	root := setupStubEnv(t)
	origTimeout := idleTimeout
	idleTimeout = time.Minute
	t.Cleanup(func() { idleTimeout = origTimeout })

	actor := newTestActor(t, 4, 200, 16440)

	appA := filepath.Join(root, "app-a.sh")
	writeExecutable(t, appA, "#!/bin/sh\nsleep 300\n")
	appB := filepath.Join(root, "app-b.sh")
	writeExecutable(t, appB, "#!/bin/sh\nsleep 300\n")

	if _, err := testLaunch(t, actor, "a", appA, nil, 800, 600); err != nil {
		t.Fatalf("session a launch 应该成功: %v", err)
	}
	if _, err := testLaunch(t, actor, "b", appB, nil, 800, 600); err != nil {
		t.Fatalf("session b launch 应该成功: %v", err)
	}

	// 只把 a 拨到很久以前，b 保持刚刚活跃。
	runOnActor(t, actor, func(a *daemonActor) {
		a.targets["a"].lastBusyMs = time.Now().Add(-2 * idleTimeout).UnixMilli()
	})

	actor.inbox <- idleTickMsg{now: time.Now()}

	ok := waitUntil(t, 3*time.Second, func() bool { return !testStatus(t, actor, "a").running })
	if !ok {
		t.Fatal("session a 空闲超时，应该被回收")
	}
	if !testStatus(t, actor, "b").running {
		t.Fatal("session b 没有空闲超时，不应该被 idle reap 牵连回收")
	}
}

// TestActorIdleReapExemptsSessionWithActiveStream 真实存在的坑（Codex review
// 指出）：用户开着「电脑镜像」面板盯着一块长时间没变化的静态画面看，RFB 帧
// /输入事件都不会触发 lastBusyMs 刷新——跟 findEvictionCandidate 挑驱逐候选
// 用的是同一条"activeStreams > 0 就跳过"豁免规则，reapIdle 也要遵守，不能因为
// lastBusyMs 长期没被 touch 就把用户正看着的目标连带杀掉（可能丢未保存状态）。
func TestActorIdleReapExemptsSessionWithActiveStream(t *testing.T) {
	root := setupStubEnv(t)
	origTimeout := idleTimeout
	idleTimeout = time.Minute
	t.Cleanup(func() { idleTimeout = origTimeout })

	actor := newTestActor(t, 4, 200, 16441)

	appA := filepath.Join(root, "app-a.sh")
	writeExecutable(t, appA, "#!/bin/sh\nsleep 300\n")

	if _, err := testLaunch(t, actor, "a", appA, nil, 800, 600); err != nil {
		t.Fatalf("session a launch 应该成功: %v", err)
	}

	// lastBusyMs 拨到很久以前（模拟长时间没有新交互/画面变化），但标记成
	// 有人正开着 /stream 在看。
	setLastBusyAt(t, actor, "a", time.Now().Add(-2*idleTimeout))
	markActiveStream(t, actor, "a")

	actor.inbox <- idleTickMsg{now: time.Now()}

	// 没有确定性的"不会发生"信号，用短暂等待代替；到点还在跑就算通过。
	time.Sleep(300 * time.Millisecond)
	if !testStatus(t, actor, "a").running {
		t.Fatal("session a 有活跃 /stream 连接，不该被 idle reap 回收")
	}
}

// TestActorCapacityExceededReturnsStructuredError 池子灌满之后，新 session
// 应该收到结构化的 capacity_exceeded 错误；已经在池子里的 session 幂等
// 复用不受影响。
// TestActorCapacityExceededReturnsStructuredError 池子满了、且所有已占用
// 槽位当前都有活跃 /stream 连接（真的有人在看）时，找不到可驱逐的候选，
// 应该如实拒绝——这是自动驱逐机制的边界情况：不能为了腾位置把用户正盯着
// 看的画面强行踢掉。
func TestActorCapacityExceededReturnsStructuredError(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 2, 210, 16450)

	appA := filepath.Join(root, "app-a.sh")
	writeExecutable(t, appA, "#!/bin/sh\nsleep 300\n")
	appB := filepath.Join(root, "app-b.sh")
	writeExecutable(t, appB, "#!/bin/sh\nsleep 300\n")
	appC := filepath.Join(root, "app-c.sh")
	writeExecutable(t, appC, "#!/bin/sh\nsleep 300\n")

	if _, err := testLaunch(t, actor, "a", appA, nil, 800, 600); err != nil {
		t.Fatalf("session a launch 应该成功: %v", err)
	}
	if _, err := testLaunch(t, actor, "b", appB, nil, 800, 600); err != nil {
		t.Fatalf("session b launch 应该成功: %v", err)
	}
	// 标记 a、b 都有人正在看——没有可驱逐的候选，池子满了应该如实拒绝，
	// 不能为了腾位置强行踢掉正被人看着的画面。
	markActiveStream(t, actor, "a")
	markActiveStream(t, actor, "b")

	_, err := testLaunch(t, actor, "c", appC, nil, 800, 600)
	if err == nil {
		t.Fatal("池子已满且没有可驱逐的候选时，第三个 session 应该被拒绝")
	}
	var apiErr *apiError
	if !asAPIError(err, &apiErr) || apiErr.Code != "capacity_exceeded" {
		t.Fatalf("应该收到 capacity_exceeded: %v", err)
	}

	// 已经在池子里的 session 幂等复用不受"池子已满"影响。
	if _, err := testLaunch(t, actor, "a", appA, nil, 800, 600); err != nil {
		t.Fatalf("已在池子里的 session 幂等复用不应该受满池影响: %v", err)
	}
}

// TestActorAutoEvictsLeastRecentlyUsedUnwatchedSessionWhenPoolFull 池子满了
// 但里面有没人正在看画面的会话时，不应该硬拒绝新的 launch——应该自动挑
// lastBusyMs 最老的那个没人看的会话腾出槽位，让新请求成功，不需要用户/
// agent 做任何主动"关闭"操作。
func TestActorAutoEvictsLeastRecentlyUsedUnwatchedSessionWhenPoolFull(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 2, 212, 16452)

	appA := filepath.Join(root, "app-a.sh")
	writeExecutable(t, appA, "#!/bin/sh\nsleep 300\n")
	appB := filepath.Join(root, "app-b.sh")
	writeExecutable(t, appB, "#!/bin/sh\nsleep 300\n")
	appC := filepath.Join(root, "app-c.sh")
	writeExecutable(t, appC, "#!/bin/sh\nsleep 300\n")

	if _, err := testLaunch(t, actor, "a", appA, nil, 800, 600); err != nil {
		t.Fatalf("session a launch 应该成功: %v", err)
	}
	if _, err := testLaunch(t, actor, "b", appB, nil, 800, 600); err != nil {
		t.Fatalf("session b launch 应该成功: %v", err)
	}
	// a 比 b 更久没动静，且都没有活跃 /stream 连接——a 应该是被自动驱逐的
	// 候选。
	setLastBusyAt(t, actor, "a", time.Now().Add(-time.Hour))
	setLastBusyAt(t, actor, "b", time.Now().Add(-time.Minute))

	res, err := testLaunch(t, actor, "c", appC, nil, 800, 600)
	if err != nil {
		t.Fatalf("池子里有没人看的候选时，新 launch 应该自动腾位置成功，而不是报错: %v", err)
	}
	if res.display == "" {
		t.Fatal("应该拿到正常的 display")
	}

	statusA := testStatus(t, actor, "a")
	if statusA.running {
		t.Fatal("session a（最久没动静且没人看）应该被自动驱逐，不应该还在跑")
	}
	statusB := testStatus(t, actor, "b")
	if !statusB.running {
		t.Fatal("session b 不该被牵连，应该还在跑")
	}
}

// TestActorInvalidExecDoesNotEvictAnotherRunningSession 真实存在的坑
// （Codex review 指出）：exec 校验一度被挪进了 launchWorker 异步做，代价是
// "先分配槽位/驱逐别的 session，再校验"——`builtin/skills/app-mirror/
// SKILL.md` 明确教 agent "不确定路径就直接 launch 试"，命中无效 exec 不是
// 罕见的 agent 端笔误，是被文档鼓励的常规路径。池子满、找到可驱逐的候选
// session 时，如果这次新请求的 exec 本身就不合法，旧代码会先把候选（可能
// 带着未保存状态）拆掉，再发现请求本身是错的，造成不可逆的破坏。验证：
// 用一个不存在的 exec 路径触发驱逐场景，候选 session 应该完全不受影响，
// 新请求应该收到 invalid_request 错误。
func TestActorInvalidExecDoesNotEvictAnotherRunningSession(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 1, 213, 16453) // max=1：逼着新请求必须靠驱逐才能拿到槽位

	appA := filepath.Join(root, "app-a.sh")
	writeExecutable(t, appA, "#!/bin/sh\nsleep 300\n")
	if _, err := testLaunch(t, actor, "a", appA, nil, 800, 600); err != nil {
		t.Fatalf("session a launch 应该成功: %v", err)
	}
	setLastBusyAt(t, actor, "a", time.Now().Add(-time.Hour)) // 确保 a 会被选为驱逐候选

	invalidExec := filepath.Join(root, "does-not-exist.sh")
	_, err := testLaunch(t, actor, "b", invalidExec, nil, 800, 600)
	if err == nil {
		t.Fatal("exec 路径不存在，session b 的 launch 应该失败")
	}
	var apiErr *apiError
	if !asAPIError(err, &apiErr) || apiErr.Code != "invalid_request" {
		t.Fatalf("应该收到 invalid_request 错误，实际: %v", err)
	}

	if !testStatus(t, actor, "a").running {
		t.Fatal("session a 不该被一个本身就无效的新请求驱逐掉——校验必须先于驱逐发生")
	}
}

// TestActorRemovesEmptyIdleSessionAfterFirstLaunchValidationFails 真实存在
// 的坑（Codex review 指出）：session 第一次 launch（phaseIdle）就撞上无效
// exec 时，beginValidatedLaunch 只是把 phase 标成 phaseLaunching，从没真正
// 拿到过任何 slot/进程；校验失败之后，finishExecValidatedWithError 如果
// 只是把 phase 恢复成 phaseIdle、不把这条空记录从 a.targets 里删掉，
// reapIdle/findEvictionCandidate 都只处理 phaseRunning，永远不会碰它——
// SKILL.md 明确教 agent 不确定路径就直接 launch 试，无效 exec 不是罕见
// 情况，不同 session 反复撞上会让 a.targets 无限增长，拖慢后续每一次
// 遍历。验证：一个从未成功过的 session 撞上无效 exec 之后，应该被完全
// 从 a.targets 里删掉，不是留一条空的 phaseIdle 记录。
func TestActorRemovesEmptyIdleSessionAfterFirstLaunchValidationFails(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 216, 16456)

	invalidExec := filepath.Join(root, "does-not-exist.sh")
	_, err := testLaunch(t, actor, "never-launched", invalidExec, nil, 800, 600)
	if err == nil {
		t.Fatal("exec 路径不存在，首次 launch 应该失败")
	}
	var apiErr *apiError
	if !asAPIError(err, &apiErr) || apiErr.Code != "invalid_request" {
		t.Fatalf("应该收到 invalid_request 错误，实际: %v", err)
	}

	var exists bool
	runOnActor(t, actor, func(a *daemonActor) { _, exists = a.targets["never-launched"] })
	if exists {
		t.Fatal("从未成功 launch 过、这次又校验失败的 session 不该留一条空的 phaseIdle 记录在 a.targets 里，应该被删掉")
	}
}

// TestActorInvalidExecSwitchDoesNotTearDownOwnRunningTarget 跟上一条同一个
// 坑的另一半：同一个 session 已经有目标在跑，这次用一个无效 exec 尝试切换
// 目标（不是幂等重放，是真的换了 exec）——旧代码会先把自己正在跑的旧目标
// 拆掉，再发现新 exec 无效，同一个 session 自己的未保存状态被自己的一次
// 笔误误伤。验证：旧目标应该保持不受影响。
func TestActorInvalidExecSwitchDoesNotTearDownOwnRunningTarget(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 214, 16454)

	appA := filepath.Join(root, "app-a.sh")
	writeExecutable(t, appA, "#!/bin/sh\nsleep 300\n")
	if _, err := testLaunch(t, actor, "a", appA, nil, 800, 600); err != nil {
		t.Fatalf("首次 launch 应该成功: %v", err)
	}

	invalidExec := filepath.Join(root, "does-not-exist.sh")
	_, err := testLaunch(t, actor, "a", invalidExec, nil, 800, 600)
	if err == nil {
		t.Fatal("exec 路径不存在，这次切换目标的 launch 应该失败")
	}
	var apiErr *apiError
	if !asAPIError(err, &apiErr) || apiErr.Code != "invalid_request" {
		t.Fatalf("应该收到 invalid_request 错误，实际: %v", err)
	}

	status := testStatus(t, actor, "a")
	if !status.running {
		t.Fatal("原来的目标不该被一次无效的切换请求拆掉——校验必须先于拆除发生")
	}
	if status.exec != appA {
		t.Fatalf("原来的目标应该还是 appA，实际 exec=%q", status.exec)
	}
}

// TestActorFailedValidationRechecksOldTargetInsteadOfBlindlyRestoringRunning
// 真实存在的坑（Codex review 指出）：exec 校验期间 s.phase 被标成
// phaseLaunching，正常的 targetExitedMsg 收尾路径（handleTargetExited）
// 要求 s.phase == phaseRunning 才处理——如果旧目标恰好在这段校验窗口内
// 自己意外退出（崩溃、被 OOM killer 杀掉），退出通知会因为 phase 不匹配
// 被直接忽略掉。校验最终失败、要把 s 恢复成 phaseRunning 时，如果不重新
// 确认旧目标是不是还真的活着，就会把一个其实已经死了的目标继续当成
// "活着"：ensureAlive() 的幂等快路径只比较 exec/args/cwd 字符串，不检查
// 进程存活，会永远返回这个死掉的 display，没有任何自然触发的路径能再把
// 这个 session 救回来。验证：旧目标在校验窗口内被杀掉，校验失败之后，
// session 应该被判定成"已经死了"走正常收尾（槽位被释放、可以被新
// session 复用），不能停留在一个假的 phaseRunning 状态。
func TestActorFailedValidationRechecksOldTargetInsteadOfBlindlyRestoringRunning(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 1, 215, 16455) // max=1：方便验证槽位真的被释放了

	appA := filepath.Join(root, "app-a.sh")
	writeExecutable(t, appA, "#!/bin/sh\nexec sleep 300\n")
	if _, err := testLaunch(t, actor, "a", appA, nil, 800, 600); err != nil {
		t.Fatalf("首次 launch 应该成功: %v", err)
	}

	// 白盒模拟"校验正在进行中，旧目标这时候意外退出"：直接把 phase 拨成
	// phaseLaunching（校验期间的真实状态），杀掉真实的目标进程，然后手工
	// 构造一条校验失败的 execValidatedMsg——跳过真实的异步校验时序，直接
	// 验证 handleExecValidated 收到失败结果时的收尾逻辑本身，不依赖真实
	// 撞上这个窄时间窗口的运气。
	var gen uint64
	var targetPID int
	runOnActor(t, actor, func(a *daemonActor) {
		s := a.targets["a"]
		if s == nil {
			t.Fatal("session a 应该存在")
		}
		targetPID = s.cmd.Process.Pid
		s.phase = phaseLaunching
		gen = s.generation
	})
	if err := syscall.Kill(-targetPID, syscall.SIGKILL); err != nil {
		t.Fatalf("杀目标进程失败: %v", err)
	}
	// 生产存活检查以整个进程组为准；只等组长退出仍可能撞上子进程未收割的窗口。
	if !waitUntil(t, 2*time.Second, func() bool { return !processGroupAlive(targetPID) }) {
		t.Fatal("目标进程组应该已经退出")
	}

	invalidExec := filepath.Join(root, "does-not-exist.sh")
	reply := make(chan launchReply, 1)
	actor.inbox <- execValidatedMsg{
		sessionID: "a", generation: gen, previousPhase: phaseRunning,
		execPath: invalidExec, err: errInvalidRequest("模拟校验失败"),
		reply: reply,
	}
	res := <-reply
	if res.err == nil {
		t.Fatal("应该收到校验失败的错误")
	}

	if testStatus(t, actor, "a").running {
		t.Fatal("旧目标在校验期间已经死了，不该被恢复成 running:true")
	}

	// beginTeardown 是异步的（起 goroutine 杀 Xvnc 并等它真正退出，见
	// killXvncProcessAndWaitForExit），要等它真正跑完、handleTeardownDone
	// 把 session a 从 a.targets 里删掉、槽位释放之后，池子只有 1 个槽位的
	// session b 才可能拿到它。
	if !waitUntil(t, 2*time.Second, func() bool {
		var exists bool
		runOnActor(t, actor, func(a *daemonActor) { _, exists = a.targets["a"] })
		return !exists
	}) {
		t.Fatal("session a 应该在收尾完成之后被从 a.targets 里删掉")
	}

	// 池子只有 1 个槽位——如果收尾正确释放了槽位，新 session 应该能正常
	// 拿到它；如果 session a 卡在一个假的 phaseRunning 状态占着槽位不放，
	// 这次 launch 会拿不到槽位。
	appB := filepath.Join(root, "app-b.sh")
	writeExecutable(t, appB, "#!/bin/sh\nsleep 300\n")
	if _, err := testLaunch(t, actor, "b", appB, nil, 800, 600); err != nil {
		t.Fatalf("session a 的槽位应该已经被正确释放，session b 应该能拿到它: %v", err)
	}
}

// TestActorProtectsRecentlyTouchedSessionFromEvictionEvenAsSoleCandidate
// 真实存在的坑（Codex review 指出）：computer CLI 的交互动词（click/drag/
// type/screenshot...）不经过 appmirrord 转发——ensureAlive() 拿到存活确认
// 后，CLI 进程直接连 X11 跑完 xdotool 步骤（比如 drag 的 mousedown→
// mousemove→mouseup 四步），appmirrord 对这段"确认存活"到"真正操作完"
// 之间的窗口完全不知情。ensureAlive() 命中的正是 handleLaunch 幂等分支，
// 会 touch lastBusyMs——如果这一刻恰好有另一个 session 因为池子满了触发
// 驱逐，且这个刚被 touch 的 session 是唯一没有活跃 /stream 连接的候选，
// 旧代码的 findEvictionCandidate 只看"是不是最老"，唯一候选无论多新都会
// 被选中并杀掉：正在跑的多步交互动作可能中途失败，更严重的是这个
// session 的 display 号会被复用给新目标，若失败点落在杀掉之后、复用
// 之前，后续步骤会把输入事件送进另一个 session 的窗口，等于跨 session
// 隔离被绕过。验证：s1 launch 后模拟 ensureAlive 刚 touch 过（lastBusyMs
// 设为当下），此时 s2 触发驱逐应该因为找不到候选而如实拒绝，不能把 s1
// 评为可驱逐对象——即使 s1 是当前唯一的候选。
func TestActorProtectsRecentlyTouchedSessionFromEvictionEvenAsSoleCandidate(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 1, 213, 16453) // max=1：s1 天然是唯一候选

	app1 := filepath.Join(root, "app-1.sh")
	writeExecutable(t, app1, "#!/bin/sh\nsleep 300\n")
	app2 := filepath.Join(root, "app-2.sh")
	writeExecutable(t, app2, "#!/bin/sh\nsleep 300\n")

	if _, err := testLaunch(t, actor, "s1", app1, nil, 800, 600); err != nil {
		t.Fatalf("s1 launch 应该成功: %v", err)
	}
	// 模拟 ensureAlive() 刚为一次交互动作 touch 过——CLI 马上要直连 X11 跑
	// xdotool，appmirrord 对这段窗口不知情，只能靠这次 touch 判断"最近被
	// 用过，不该被驱逐"。
	setLastBusyAt(t, actor, "s1", time.Now())

	_, err := testLaunch(t, actor, "s2", app2, nil, 800, 600)
	if err == nil {
		t.Fatal("s1 刚被交互动词 touch 过，即使是唯一候选也不该被驱逐，s2 应该拿到 capacity_exceeded")
	}
	var apiErr *apiError
	if !asAPIError(err, &apiErr) || apiErr.Code != "capacity_exceeded" {
		t.Fatalf("应该收到 capacity_exceeded: %v", err)
	}
	if !testStatus(t, actor, "s1").running {
		t.Fatal("s1 不该在刚被 touch 过的保护窗口内被驱逐")
	}

	// 保护窗口本身是时间限定的，不是永久豁免——touch 时间落在窗口外之后，
	// 同一个 s1 应该恢复成正常可驱逐候选，不然池子会被一个早已不再交互的
	// session 永久占死。
	setLastBusyAt(t, actor, "s1", time.Now().Add(-2*time.Duration(interactionLeaseMs)*time.Millisecond))
	if _, err := testLaunch(t, actor, "s2", app2, nil, 800, 600); err != nil {
		t.Fatalf("s1 的保护窗口已经过期，s2 应该能正常驱逐它拿到槽位: %v", err)
	}
	if testStatus(t, actor, "s1").running {
		t.Fatal("保护窗口过期后 s1 应该能被正常驱逐")
	}
}

// markActiveStream/setLastBusyAt：白盒测试辅助，统一走 runOnActor 避免跟
// actor 自己的 goroutine 产生数据竞争（同 stream_test.go 的既有约定）。
func markActiveStream(t *testing.T, actor *daemonActor, sessionID string) {
	t.Helper()
	runOnActor(t, actor, func(a *daemonActor) {
		s := a.targets[sessionID]
		if s == nil {
			t.Fatalf("session %s 应该已经存在", sessionID)
		}
		s.activeStreams++
	})
}

func setLastBusyAt(t *testing.T, actor *daemonActor, sessionID string, at time.Time) {
	t.Helper()
	runOnActor(t, actor, func(a *daemonActor) {
		s := a.targets[sessionID]
		if s == nil {
			t.Fatalf("session %s 应该已经存在", sessionID)
		}
		s.lastBusyMs = at.UnixMilli()
	})
}

// TestActorConcurrentLaunchSameSessionRejected 同一 session 并发两个
// launchReq，第二个必须立刻收到 launch_in_progress，不阻塞等第一个完成。
func TestActorConcurrentLaunchSameSessionRejected(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 220, 16460)

	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\nsleep 300\n")

	reply1 := make(chan launchReply, 1)
	actor.inbox <- launchReq{sessionID: "s1", exec: app, width: 800, height: 600, reply: reply1}

	// 立刻发第二个（不等第一个完成）——actor 串行处理消息，这个请求会在
	// 第一个转入 phaseLaunching 之后被处理，必然拿到 launch_in_progress。
	time.Sleep(5 * time.Millisecond)
	reply2 := make(chan launchReply, 1)
	actor.inbox <- launchReq{sessionID: "s1", exec: app, width: 800, height: 600, reply: reply2}

	start := time.Now()
	res2 := <-reply2
	elapsed := time.Since(start)
	if res2.err == nil {
		t.Fatal("同一 session 并发的第二个 launch 应该被拒绝")
	}
	var apiErr *apiError
	if !asAPIError(res2.err, &apiErr) || apiErr.Code != "launch_in_progress" {
		t.Fatalf("应该是 launch_in_progress: %v", res2.err)
	}
	if elapsed > time.Second {
		t.Fatalf("第二个请求应该立刻被拒绝，不应该阻塞等第一个完成，实际耗时 %v", elapsed)
	}

	res1 := <-reply1
	if res1.err != nil {
		t.Fatalf("第一个请求最终应该成功: %v", res1.err)
	}
}

// TestActorLaunchDuringTeardownIsRejectedThenSucceedsAfterTeardownCompletes
// 新模型下才会出现的合法中间态（旧代码的 shutdownTarget 是同步持锁完成，
// 不存在这个状态）：teardown 是异步的，phaseStopping 期间到达的新 launch
// 请求必须被拒绝（retryable），不能跟正在进行的回收撞在一起；teardown 真正
// 完成之后，同一 session 应该能重新正常 launch。
func TestActorLaunchDuringTeardownIsRejectedThenSucceedsAfterTeardownCompletes(t *testing.T) {
	root := setupStubEnv(t)
	origTimeout := idleTimeout
	idleTimeout = time.Minute
	t.Cleanup(func() { idleTimeout = origTimeout })

	actor := newTestActor(t, 4, 230, 16470)

	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\nsleep 300\n")

	if _, err := testLaunch(t, actor, "s1", app, nil, 800, 600); err != nil {
		t.Fatalf("launch 应该成功: %v", err)
	}

	runOnActor(t, actor, func(a *daemonActor) {
		a.targets["s1"].lastBusyMs = time.Now().Add(-2 * idleTimeout).UnixMilli()
	})
	actor.inbox <- idleTickMsg{now: time.Now()}

	// teardown 刚触发、大概率还没跑完的这个窗口里立刻尝试重新 launch。
	_, err := testLaunch(t, actor, "s1", app, nil, 800, 600)
	if err != nil {
		var apiErr *apiError
		if asAPIError(err, &apiErr) && apiErr.Code == "launch_in_progress" {
			// 命中了 phaseStopping 窗口，符合预期；teardown 完成后重试应该成功。
			ok := waitUntil(t, 3*time.Second, func() bool {
				_, err := testLaunch(t, actor, "s1", app, nil, 800, 600)
				return err == nil
			})
			if !ok {
				t.Fatal("teardown 完成后应该能重新 launch 成功")
			}
			return
		}
		t.Fatalf("teardown 期间的 launch 只应该收到 launch_in_progress，实际: %v", err)
	}
	// 没命中窗口（teardown 已经跑完了）也是合法结果，直接算通过。
}

// TestActorStreamInfoLazyStartsAndSelfHealsWebsockify 旧场景（websockify_test.go
// 的 TestEnsureWebsockifyIdempotent/TestEnsureWebsockifySelfHealsAfterCrash）在
// 新模型下的等价覆盖：websockify 现在懒启动（见 launchWorker 里的说明），
// 第一次 streamInfoReq 才真正拉起它；它中途崩溃后，下一次 streamInfoReq 应该
// 自动重新拉起一个新的实例（不同 pid），而不是一直返回一个死掉的端口。
func TestActorStreamInfoLazyStartsAndSelfHealsWebsockify(t *testing.T) {
	root := setupStubEnv(t)
	logFile := setupWebsockifyStub(t, root)
	actor := newTestActor(t, 4, 240, 16480)

	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\nsleep 300\n")

	if _, err := testLaunch(t, actor, "s1", app, nil, 800, 600); err != nil {
		t.Fatalf("launch 应该成功: %v", err)
	}

	// launch 阶段不应该已经拉起 websockify（懒启动）。
	if b, _ := os.ReadFile(logFile); len(b) != 0 {
		t.Fatalf("launch 阶段不应该拉起 websockify，实际日志：%q", b)
	}

	streamInfo := func() streamInfoReply {
		reply := make(chan streamInfoReply, 1)
		actor.inbox <- streamInfoReq{sessionID: "s1", reply: reply}
		return <-reply
	}

	res1 := streamInfo()
	if res1.err != nil {
		t.Fatalf("第一次 streamInfoReq 应该成功懒启动 websockify: %v", res1.err)
	}
	var firstPID int
	runOnActor(t, actor, func(a *daemonActor) {
		firstPID = a.targets["s1"].websockifyCmd.Process.Pid
	})

	// 幂等：第二次立刻再查一次，不应该重新拉起（同一个 pid）。
	streamInfo()
	var secondPID int
	runOnActor(t, actor, func(a *daemonActor) {
		secondPID = a.targets["s1"].websockifyCmd.Process.Pid
	})
	if secondPID != firstPID {
		t.Fatalf("websockify 还活着时不应该重复拉起: first=%d second=%d", firstPID, secondPID)
	}

	// 杀掉它，模拟中途崩溃。
	if err := exec.Command("kill", "-9", strconv.Itoa(firstPID)).Run(); err != nil {
		t.Fatalf("杀 websockify 失败: %v", err)
	}
	ok := waitUntil(t, 2*time.Second, func() bool { return !processAlive(firstPID) })
	if !ok {
		t.Fatal("websockify 应该已经被杀死")
	}

	res3 := streamInfo()
	if res3.err != nil {
		t.Fatalf("websockify 崩溃后，streamInfoReq 应该自动重新拉起: %v", res3.err)
	}
	var thirdPID int
	runOnActor(t, actor, func(a *daemonActor) {
		thirdPID = a.targets["s1"].websockifyCmd.Process.Pid
	})
	if thirdPID == firstPID || thirdPID == 0 {
		t.Fatalf("自愈应该拉起一个新进程，而不是复用已经死掉的 pid: first=%d third=%d", firstPID, thirdPID)
	}
}

// TestActorReservesStreamSlotBeforeConnectionEstablishes 真实存在的坑（Codex
// review 指出）：handleStreamInfo 把 websockify 端口发给调用方之后，调用方
// （noVNC）还要经过 WS 升级 + 连本地 websockify 这段真实 I/O 才会真正把
// /stream 连接建立起来（见 stream.go handleStream）。旧代码只在连接真正建立
// 后才 +1 activeStreams，这段窗口期里 findEvictionCandidate 会把这个 session
// 误判成"没人在用"，池子紧张时能被另一个 launch 请求抢先驱逐掉——用户刚点开
// 「电脑镜像」面板，画面还没出来就被踢了。验证：streamInfoReq 一旦成功回复，
// 即使调用方还没真正发起 /stream 连接，这个 session 也不该再被选为驱逐对象。
func TestActorReservesStreamSlotBeforeConnectionEstablishes(t *testing.T) {
	root := setupStubEnv(t)
	setupWebsockifyStub(t, root)
	actor := newTestActor(t, 1, 250, 16560) // max=1：逼着第二个 launch 必须靠驱逐才能拿到槽位

	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\nsleep 300\n")

	if _, err := testLaunch(t, actor, "s1", app, nil, 800, 600); err != nil {
		t.Fatalf("s1 launch 失败: %v", err)
	}

	streamReply := make(chan streamInfoReply, 1)
	actor.inbox <- streamInfoReq{sessionID: "s1", reply: streamReply}
	res := <-streamReply
	if res.err != nil {
		t.Fatalf("streamInfoReq 应该成功懒启动 websockify: %v", res.err)
	}
	// 到这里为止就是真实时序：handleStreamInfo 已经把 websockify 端口发给了
	// 调用方，但调用方（noVNC/浏览器）还没真正发起 WS 升级去连 /stream——这
	// 正是 Codex review 指出的竞态窗口。

	_, err := testLaunch(t, actor, "s2", app, nil, 800, 600)
	if err == nil {
		t.Fatal("池子只有一个槽位、s1 正等着有人连 /stream，s2 不该能直接抢到槽位")
	}
	var apiErr *apiError
	if !errors.As(err, &apiErr) || apiErr.Code != "capacity_exceeded" {
		t.Fatalf("s1 预占着槽位时，s2 应该拿到 capacity_exceeded，而不是把 s1 驱逐掉，实际: %v", err)
	}

	if !testStatus(t, actor, "s1").running {
		t.Fatal("s1 不该在还没人连上 /stream 的这段窗口期被误驱逐")
	}
}

// TestActorShutdownKillsInFlightLaunchBeforeItCompletes 真实存在的坑（Codex
// review 指出）：session 处于 phaseLaunching 期间（Xvnc/目标进程已经真实
// 拉起，还没跑完宽限期判定）时如果 appmirrord 收到 SIGTERM（二进制升级
// 重启），这两个进程不能变成孤儿一直占着 display/端口，不然下次 launch 在
// 同一个 display 上会撞车。验证：故意拉长 launchGrace 把 session 卡在
// phaseLaunching，确认此时已经真实拉起的目标/Xvnc 进程在 shutdownMsg 发出
// 后确实会被杀掉——不通过读 sessionState 内部字段验证（launchWorker 在途
// 期间不再把进程句柄写进 sessionState，见 shutdownGuard 头注释：这类窗口期
// 现在由 worker 自己响应 shutdownCh 收尾，不依赖 actor 是否已经知道这个
// 进程存在），而是让目标/Xvnc 桩程序各自把自己的 pid 写到文件里，从外部
// 黑盒验证真实的进程生死。
func TestActorShutdownKillsInFlightLaunchBeforeItCompletes(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 200, 16500)

	oldGrace := launchGrace
	launchGrace = 3 * time.Second // 撑住宽限期，保证 shutdown 发生在 phaseLaunching 期间
	t.Cleanup(func() { launchGrace = oldGrace })

	xvncPidFile := filepath.Join(root, "xvnc.pid")
	stubXvnc := filepath.Join(root, "stub-xvnc-record-pid.sh")
	writeExecutable(t, stubXvnc, `#!/bin/sh
echo $$ > "`+xvncPidFile+`"
mkdir -p "$STUB_X11_DIR"
touch "$STUB_X11_DIR/X${1#:}"
sleep 300
`)
	xvncBin = stubXvnc

	targetPidFile := filepath.Join(root, "target.pid")
	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\necho $$ > \""+targetPidFile+"\"\nsleep 300\n")

	reply := make(chan launchReply, 1)
	actor.inbox <- launchReq{sessionID: "s1", exec: app, width: 800, height: 600, reply: reply}

	xvncPIDRaw, err := waitForFileContent(t, xvncPidFile, 2*time.Second)
	if err != nil {
		t.Fatalf("没能读到 Xvnc pid: %v", err)
	}
	targetPIDRaw, err := waitForFileContent(t, targetPidFile, 2*time.Second)
	if err != nil {
		t.Fatalf("没能读到目标进程 pid: %v", err)
	}
	xvncPID, err := strconv.Atoi(strings.TrimSpace(xvncPIDRaw))
	if err != nil {
		t.Fatalf("解析 Xvnc pid 失败: %v", err)
	}
	targetPID, err := strconv.Atoi(strings.TrimSpace(targetPIDRaw))
	if err != nil {
		t.Fatalf("解析目标进程 pid 失败: %v", err)
	}
	if !processAlive(targetPID) || !processAlive(xvncPID) {
		t.Fatal("前置条件不成立：目标/Xvnc 进程应该都还活着")
	}

	var phase sessionPhase
	runOnActor(t, actor, func(a *daemonActor) {
		if s := a.targets["s1"]; s != nil {
			phase = s.phase
		}
	})
	if phase != phaseLaunching {
		t.Fatalf("前置条件不成立：这次 launch 应该还卡在 phaseLaunching，实际 phase=%v", phase)
	}

	done := make(chan struct{})
	actor.inbox <- shutdownMsg{done: done}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("shutdownMsg 应该很快完成，不该超时")
	}

	for name, pid := range map[string]int{"目标进程": targetPID, "Xvnc": xvncPID} {
		if !waitUntil(t, 2*time.Second, func() bool { return !processAlive(pid) }) {
			t.Fatalf("%s(pid %d) 应该在 phaseLaunching 期间就被 shutdownMsg 杀掉，但还活着——升级重启后会变成孤儿", name, pid)
		}
	}

	// 排空这次被 shutdown 打断而失败的 launch 请求，避免测试提前退出时
	// 遗留一个永远等不到 reply 的 goroutine。
	select {
	case <-reply:
	case <-time.After(3 * time.Second):
	}
}

// TestActorShutdownKillsXvncEvenWhileStillWaitingForItsSocketToBeReady 真实
// 存在的坑（Codex review 指出），比
// TestActorShutdownKillsInFlightLaunchBeforeItCompletes 覆盖的窗口更早：
// 那条测试里的桩 Xvnc 一起来就立刻建好了 socket，shutdown 撞上的是"Xvnc 已
// 就绪、还在等目标进程宽限期"这个阶段；这里验证更靠前的阶段——Xvnc 进程
// 已经真的拉起来了，但它自己的 X11 socket 还没出现，launchWorker 还卡在
// waitXvncReady 的轮询里。早期实现（startXvnc 没拆分之前）这段窗口里
// shutdownGuard 根本没登记这个进程，是真正的 OS 级孤儿风险；拆分之后
// guard 会在 cmd 一拿到手（startXvncProcess 成功返回）就立刻登记，
// 这条测试验证的正是这一步：shutdown 发生在"进程已存在、socket 还没建好"
// 这个窗口内时，进程依然会被杀掉，且 shutdownMsg 本身能在合理时间内完成
// （不会被 waitXvncReady 自己的轮询循环拖到耗尽整个超时预算，见
// waitXvncReady 头注释）。
func TestActorShutdownKillsXvncEvenWhileStillWaitingForItsSocketToBeReady(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 201, 16501)
	origMax, origDelay := xvncReadyMaxAttempts.Load(), xvncReadyPollDelayNs.Load()
	xvncReadyMaxAttempts.Store(100) // 给足轮询预算，保证 shutdown 会撞在这个窗口内
	xvncReadyPollDelayNs.Store(int64(20 * time.Millisecond))
	t.Cleanup(func() {
		xvncReadyMaxAttempts.Store(origMax)
		xvncReadyPollDelayNs.Store(origDelay)
	})

	xvncPidFile := filepath.Join(root, "xvnc.pid")
	// 故意不建 socket 文件——让 waitXvncReady 一直等，模拟"进程已经真的拉起，
	// 但还没就绪"这个窗口。
	stubXvnc := filepath.Join(root, "stub-xvnc-never-ready.sh")
	writeExecutable(t, stubXvnc, `#!/bin/sh
echo $$ > "`+xvncPidFile+`"
sleep 300
`)
	xvncBin = stubXvnc

	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\nsleep 300\n")

	reply := make(chan launchReply, 1)
	actor.inbox <- launchReq{sessionID: "s1", exec: app, width: 800, height: 600, reply: reply}

	xvncPIDRaw, err := waitForFileContent(t, xvncPidFile, 2*time.Second)
	if err != nil {
		t.Fatalf("没能读到 Xvnc pid: %v", err)
	}
	xvncPID, err := strconv.Atoi(strings.TrimSpace(xvncPIDRaw))
	if err != nil {
		t.Fatalf("解析 Xvnc pid 失败: %v", err)
	}
	if !processAlive(xvncPID) {
		t.Fatal("前置条件不成立：Xvnc 进程应该还活着")
	}

	done := make(chan struct{})
	actor.inbox <- shutdownMsg{done: done}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("shutdownMsg 应该在合理时间内完成——不该被 waitXvncReady 自己的轮询循环拖到耗尽整个超时预算")
	}

	if !waitUntil(t, 2*time.Second, func() bool { return !processAlive(xvncPID) }) {
		t.Fatalf("Xvnc(pid %d) 应该在 waitXvncReady 还没返回时就被 shutdownMsg 杀掉，但还活着——升级重启后会变成孤儿", xvncPID)
	}

	select {
	case <-reply:
	case <-time.After(3 * time.Second):
	}
}

// TestActorIgnoresStaleWebsockifyExitAfterSelfHealRestart 真实存在的坑
// （Codex review 指出）：websockify 意外死亡触发的退出消息和自愈重启各自走
// 独立的 goroutine 往 actor.inbox 发消息，先后顺序不保证——如果旧实例的退出
// 消息在自愈重启换上新实例之后才被 actor 处理到，光凭 sessionState.generation
// （只在整个 session 重新 launch 时才变，websockify 单独重启不会碰它）判断
// 是否作废是不够的，会把刚换上的、活得好好的新实例句柄当"死了"清掉——下一次
// /stream 请求会在这个还活着的端口上再起一个 websockify，actor 从此彻底
// 失去对这个正常工作实例的追踪。验证：模拟旧实例的退出消息在新实例已经换上
// 之后才送达，不该清掉新实例的句柄；对应新实例自己的退出消息则应该正常清掉。
func TestActorIgnoresStaleWebsockifyExitAfterSelfHealRestart(t *testing.T) {
	root := setupStubEnv(t)
	setupWebsockifyStub(t, root)
	actor := newTestActor(t, 4, 260, 16600)

	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\nsleep 300\n")

	if _, err := testLaunch(t, actor, "s1", app, nil, 800, 600); err != nil {
		t.Fatalf("launch 应该成功: %v", err)
	}

	streamInfo := func() streamInfoReply {
		reply := make(chan streamInfoReply, 1)
		actor.inbox <- streamInfoReq{sessionID: "s1", reply: reply}
		return <-reply
	}

	if res := streamInfo(); res.err != nil {
		t.Fatalf("第一次 streamInfoReq 应该成功懒启动 websockify: %v", res.err)
	}

	var gen, wsGen1 uint64
	var firstPID int
	runOnActor(t, actor, func(a *daemonActor) {
		s := a.targets["s1"]
		gen = s.generation
		wsGen1 = s.websockifyGeneration
		firstPID = s.websockifyCmd.Process.Pid
	})

	if err := exec.Command("kill", "-9", strconv.Itoa(firstPID)).Run(); err != nil {
		t.Fatalf("杀 websockify 失败: %v", err)
	}
	if !waitUntil(t, 2*time.Second, func() bool { return !processAlive(firstPID) }) {
		t.Fatal("websockify 应该已经被杀死")
	}

	if res := streamInfo(); res.err != nil {
		t.Fatalf("自愈重启应该成功: %v", res.err)
	}

	var wsGen2 uint64
	var secondPID int
	runOnActor(t, actor, func(a *daemonActor) {
		s := a.targets["s1"]
		wsGen2 = s.websockifyGeneration
		secondPID = s.websockifyCmd.Process.Pid
	})
	if secondPID == firstPID || secondPID == 0 {
		t.Fatalf("自愈应该换上一个新实例: first=%d second=%d", firstPID, secondPID)
	}
	if wsGen2 == wsGen1 {
		t.Fatal("websockifyGeneration 应该在换实例后递增")
	}

	// 模拟第一个（已死）实例的退出消息姗姗来迟，在第二个实例已经换上之后
	// 才被 actor 处理到。
	actor.inbox <- websockifyExitedMsg{sessionID: "s1", generation: gen, websockifyGeneration: wsGen1}
	var cmdAfterStaleExit *exec.Cmd
	runOnActor(t, actor, func(a *daemonActor) {
		cmdAfterStaleExit = a.targets["s1"].websockifyCmd
	})
	if cmdAfterStaleExit == nil {
		t.Fatal("来自旧实例的过期退出消息不该清掉刚换上的新实例句柄")
	}
	if cmdAfterStaleExit.Process.Pid != secondPID {
		t.Fatalf("句柄应该仍然指向新实例: 期望 pid=%d 实际 pid=%d", secondPID, cmdAfterStaleExit.Process.Pid)
	}

	// 真正对应当前实例的退出消息，应该照常清掉。
	actor.inbox <- websockifyExitedMsg{sessionID: "s1", generation: gen, websockifyGeneration: wsGen2}
	var cmdAfterRealExit *exec.Cmd
	runOnActor(t, actor, func(a *daemonActor) {
		cmdAfterRealExit = a.targets["s1"].websockifyCmd
	})
	if cmdAfterRealExit != nil {
		t.Fatal("对应当前实例的退出消息应该正常清掉句柄")
	}
}

// TestActorShutdownKillsXvncDirectlyNotAsProcessGroup 真实存在的坑（Codex
// review 指出）：startXvnc（xvnc.go）拉起 Xvnc 时没有设置 Setpgid，Xvnc 进程
// 留在 appmirrord 自己的进程组里，不是以它自己 pid 命名的独立组——handleShutdown
// 却用 syscall.Kill(-s.xvncCmd.Process.Pid, ...) 当成进程组去杀，内核找不到
// 这样一个进程组，返回 ESRCH，Xvnc 完全没被动到。
//
// TestActorShutdownKillsAllManagedProcessGroups 那条测试测不出这个问题：它
// 同时起了 target（真的 Setpgid，组关掉有效）和 Xvnc，杀掉 target 触发的
// targetExitedMsg -> handleTargetExited -> beginTeardown 这条正常收尾链路
// 会顺带用正确的直接 kill 把 Xvnc 也收掉，掩盖了 handleShutdown 自己那行
// 坏掉的 kill 逻辑——生产环境里 main.go 在 shutdownMsg 完成后几乎立刻
// os.Exit(0)，等不到这条异步链路真正跑完。这里直接往 actor 内部注入一个
// 只有 xvncCmd、没有 cmd/没有任何 watcher goroutine 的 sessionState，隔离掉
// 这条侥幸生效的连带清理路径，只验证 handleShutdown 自己对 Xvnc 的 kill
// 逻辑本身是否有效。
func TestActorShutdownKillsXvncDirectlyNotAsProcessGroup(t *testing.T) {
	actor := newTestActor(t, 4, 270, 16700)

	// 真实 startXvnc 的拉起方式：不设置 Setpgid，子进程留在调用方自己的
	// 进程组里。
	xvncCmd := exec.Command("sleep", "300")
	if err := xvncCmd.Start(); err != nil {
		t.Fatalf("启动假 Xvnc 失败: %v", err)
	}
	// 真实 startXvnc 会起一个后台 goroutine reap 这个进程（见 xvnc.go），
	// 不这样做的话 SIGKILL 之后进程会变成僵尸而不是真正消失——kill(pid, 0)
	// 对僵尸进程仍然返回成功，processAlive 会一直误判成"还活着"，跟这里
	// 要验证的东西无关，纯粹是不 reap 导致的测试假象。
	go func() { _ = xvncCmd.Wait() }()
	xvncPid := xvncCmd.Process.Pid
	t.Cleanup(func() {
		if processAlive(xvncPid) {
			_ = xvncCmd.Process.Kill()
		}
	})
	if !processAlive(xvncPid) {
		t.Fatal("假 Xvnc 应该先正常启动")
	}

	runOnActor(t, actor, func(a *daemonActor) {
		a.targets["s1"] = &sessionState{
			sessionID: "s1", phase: phaseRunning, slot: -1, xvncCmd: xvncCmd,
		}
	})

	done := make(chan struct{})
	actor.inbox <- shutdownMsg{done: done}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("shutdownMsg 应该很快完成，不该超时")
	}

	if !waitUntil(t, 1*time.Second, func() bool { return !processAlive(xvncPid) }) {
		t.Fatal("handleShutdown 应该能直接杀掉 Xvnc（它不是 Setpgid 起的，" +
			"不能当成进程组去杀），但它还活着——升级重启后会变成孤儿，" +
			"带着 display/RFB 端口跟新进程撞车")
	}
}

// TestActorShutdownKillsInFlightWebsockifyRestart 跟
// TestActorShutdownKillsInFlightLaunchBeforeItCompletes 是同一类场景在
// websockify 懒重启 worker 上的对应验证：故意用一个慢 websockify 桩把重启
// 卡在"进程已经真实拉起、还没来得及把结果报回 actor"这个窗口，确认
// shutdownMsg 发出后这个进程也会被杀掉，不会变成占着端口不放的孤儿。
func TestActorShutdownKillsInFlightWebsockifyRestart(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 291, 16901)

	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\nsleep 300\n")
	if _, err := testLaunch(t, actor, "s1", app, nil, 800, 600); err != nil {
		t.Fatalf("launch 应该成功: %v", err)
	}

	wsPidFile := filepath.Join(root, "ws.pid")
	stub := filepath.Join(root, "stub-websockify-slow-record-pid.sh")
	writeExecutable(t, stub, "#!/bin/sh\necho $$ > \""+wsPidFile+"\"\nsleep 300\n")
	websockifyBin = stub

	reply := make(chan streamInfoReply, 1)
	actor.inbox <- streamInfoReq{sessionID: "s1", reply: reply}

	wsPIDRaw, err := waitForFileContent(t, wsPidFile, 2*time.Second)
	if err != nil {
		t.Fatalf("没能读到 websockify pid: %v", err)
	}
	wsPID, err := strconv.Atoi(strings.TrimSpace(wsPIDRaw))
	if err != nil {
		t.Fatalf("解析 websockify pid 失败: %v", err)
	}
	if !processAlive(wsPID) {
		t.Fatal("前置条件不成立：websockify 进程应该还活着")
	}

	done := make(chan struct{})
	actor.inbox <- shutdownMsg{done: done}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("shutdownMsg 应该很快完成，不该超时")
	}

	if !waitUntil(t, 2*time.Second, func() bool { return !processAlive(wsPID) }) {
		t.Fatal("重启中的 websockify 应该被 shutdownMsg 杀掉，但它还活着——" +
			"升级重启后会变成孤儿，占着端口不放")
	}

	// 排空这次被 shutdown 打断而失败的 /stream 请求。
	select {
	case <-reply:
	case <-time.After(1 * time.Second):
	}
}

// TestShutdownGuardRunsCleanupWhenShutdownFires 验证 shutdownGuard 的基本
// 行为：register 之后关掉 shutdownCh，登记的清理函数应该被执行。
func TestShutdownGuardRunsCleanupWhenShutdownFires(t *testing.T) {
	shutdownCh := make(chan struct{})
	g := newShutdownGuard(shutdownCh)
	defer g.stop()

	ran := make(chan struct{}, 1)
	g.register(func() { ran <- struct{}{} })

	close(shutdownCh)
	select {
	case <-ran:
	case <-time.After(2 * time.Second):
		t.Fatal("shutdownCh 关闭后，已登记的清理函数应该被执行")
	}
}

// TestShutdownGuardRunsCleanupImmediatelyIfAlreadyShutDown 验证"先关闭
// shutdownCh、后 register"这个顺序也不会漏——不能真的排队等一个不会再来的
// 信号，得立刻执行。
func TestShutdownGuardRunsCleanupImmediatelyIfAlreadyShutDown(t *testing.T) {
	shutdownCh := make(chan struct{})
	close(shutdownCh)
	g := newShutdownGuard(shutdownCh)
	defer g.stop()

	// 给 guard 内部的监听 goroutine 一点时间先跑到 select 命中 shutdownCh、
	// 把 g.shutdown 置为 true——不然这条测试无法区分"确实是靠 register 内部
	// 的立即执行分支"还是"碰巧还没关闭就注册上了"。
	time.Sleep(50 * time.Millisecond)

	ran := make(chan struct{}, 1)
	g.register(func() { ran <- struct{}{} })

	select {
	case <-ran:
	case <-time.After(2 * time.Second):
		t.Fatal("shutdown 已经发生之后才 register 的清理函数也应该立刻执行")
	}
}

// TestShutdownGuardStopPreventsCleanup 验证正常收尾路径：worker 自己确定
// 不会再 register 新资源（真实场景是 launch 成功、资源所有权转交给
// sessionState）之后调用 stop，之后（不是紧跟着的同一时刻，而是真正过了
// 一段时间）才发生的 shutdown 不应该再触发已经登记过的清理函数——不然会
// 误杀一个已经转交给 sessionState、应该由 handleShutdown 自己那一轮遍历
// 来处理的进程。用一点延迟保证 stop() 和 close(shutdownCh) 不落在同一个
// 时间窗口里，这条用例测的是"确实先 stop 完了才 shutdown"这个正常顺序，
// 不是下面 TestShutdownGuardRaceBetweenStopAndShutdownAlwaysRunsCleanup 测的
// 那个真正的竞态窗口。
//
// 这条注释曾经认为"stop() 和 close(shutdownCh) 撞在同一个窗口"这种竞态
// 对正确性无影响，理由是 handleShutdown 自己那轮遍历会兜底——这个假设是
// 错的：launchWorkerDone 消息还在 actor inbox 里排队等处理时，handleShutdown
// 先被取出执行，会先把当时还没被这条消息填充进去的 sessionState 扫一遍
// （这个 session 此刻在 a.targets 里根本不存在，扫不到），之后 actor 才
// 处理这条消息、把这次刚拉起的资源正式并入 sessionState、ack 放行
// launchWorker，launchWorker 才走到 defer 的 stop()——这时 shutdownCh 早就
// 关了，handleShutdown 那轮遍历却已经跑完、不会再跑第二次，两条防线在这个
// 时序下根本没有重叠，谁都没兜住（Codex review 指出）。已经在 newShutdownGuard
// 内部堵住这个竞态本身（select 命中 g.done 之后非阻塞地再确认一次
// shutdownCh），不再依赖 handleShutdown 的遍历时序凑巧兜得住。
func TestShutdownGuardStopPreventsCleanup(t *testing.T) {
	shutdownCh := make(chan struct{})
	g := newShutdownGuard(shutdownCh)

	ran := make(chan struct{}, 1)
	g.register(func() { ran <- struct{}{} })
	g.stop()
	// 给内部监听 goroutine 充分时间真正从 select 的 <-g.done 分支退出，
	// 避免跟紧接着的 close(shutdownCh) 撞上上面说的那种无害竞态。
	time.Sleep(100 * time.Millisecond)

	close(shutdownCh)
	select {
	case <-ran:
		t.Fatal("worker 已经正常收尾（调用过 stop）之后，不该再执行登记过的清理函数")
	case <-time.After(200 * time.Millisecond):
	}
}

// TestShutdownGuardRaceBetweenStopAndShutdownAlwaysRunsCleanup 直接复现
// Codex review 指出的那个真实场景：shutdownCh 已经关闭、stop() 也几乎在
// 同一时刻被调用（launchWorkerDone 消息排队等处理期间 handleShutdown 先
// 关了 shutdownCh，actor 才处理完这条消息、ack 放行 worker 走到 stop()）——
// 这种情况下清理函数必须被执行，不能因为内部 select 随机选中了 g.done
// 就漏掉，否则这次刚整进 sessionState 的进程会变成真正的 OS 级孤儿。
//
// 因为 select 在两个 case 同时 ready 时是均匀随机选择的，只跑一次不足以
// 暴露旧代码的问题（大约一半概率恰好蒙对）；跑够多轮，旧代码里"cleanup
// 有时候被跳过"这件事必然会在某一轮暴露出来。
func TestShutdownGuardRaceBetweenStopAndShutdownAlwaysRunsCleanup(t *testing.T) {
	const iterations = 500
	for i := 0; i < iterations; i++ {
		shutdownCh := make(chan struct{})
		g := newShutdownGuard(shutdownCh)

		ran := make(chan struct{}, 1)
		g.register(func() { ran <- struct{}{} })

		// 不加任何延迟，让 close(shutdownCh) 和 g.stop()（内部 close(g.done)）
		// 尽量落在同一个调度窗口里，让内部 goroutine 的 select 真正面对
		// "两个 case 都已经 ready" 的局面，而不是先后分明、根本不构成竞态。
		close(shutdownCh)
		g.stop()

		select {
		case <-ran:
		case <-time.After(2 * time.Second):
			t.Fatalf("第 %d 轮：shutdownCh 和 stop() 竞态时，清理函数应该总是被执行，不能被漏掉", i)
		}
	}
}

// TestShutdownGuardStopBlocksUntilCleanupActuallyFinishes 只堵住"选错分支"
// 不够（上面那条测的是这个）——还必须堵住"选对了分支、但清理还没跑完，
// stop() 就已经返回"这个更细的窗口（Codex review 指出）：调用方
// （launchWorker）紧接着 stop() 之后一般会做 asyncWorkers.Done()，如果
// stop() 提前返回，handleShutdown 的 asyncWorkers.Wait() 可能在清理真正
// 执行之前就判定"所有 worker 都收尾完了"，让 main.go 提前 os.Exit，把还没
// 清理完的目标/Xvnc 进程留成孤儿。用一个会明显耗时的清理函数验证：stop()
// 返回时，清理函数必须已经真正跑完，不是"决定要跑"就完事。
func TestShutdownGuardStopBlocksUntilCleanupActuallyFinishes(t *testing.T) {
	shutdownCh := make(chan struct{})
	g := newShutdownGuard(shutdownCh)

	var cleanupFinished atomic.Bool
	g.register(func() {
		time.Sleep(50 * time.Millisecond)
		cleanupFinished.Store(true)
	})

	close(shutdownCh)
	g.stop()

	if !cleanupFinished.Load() {
		t.Fatal("stop() 返回时，登记过的清理函数应该已经真正跑完，不能只是决定要跑就提前返回")
	}
}

// TestActorCapacityExceededRemovesRejectedSessionFromMap 真实存在的坑（Codex
// review 指出）：handleLaunch 为一次新请求先在 a.targets 里建一条 phaseIdle
// 记录（slot: -1），如果这次请求最终因为池子已满、找不到可驱逐对象而被拒绝
// （capacity_exceeded），这条记录之前会一直留在 a.targets 里——它不持有任何
// slot/进程，reapIdle/findEvictionCandidate 只处理 phaseRunning，永远不会
// 碰它，池子紧张期间反复有不同的新 session 撞上这条拒绝路径，a.targets 会
// 无限增长，拖慢后续每一次遍历。验证：被拒绝的 session 不应该继续留在
// a.targets 里。
func TestActorCapacityExceededRemovesRejectedSessionFromMap(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 1, 292, 16902)

	appA := filepath.Join(root, "app-a.sh")
	writeExecutable(t, appA, "#!/bin/sh\nsleep 300\n")
	appB := filepath.Join(root, "app-b.sh")
	writeExecutable(t, appB, "#!/bin/sh\nsleep 300\n")

	if _, err := testLaunch(t, actor, "a", appA, nil, 800, 600); err != nil {
		t.Fatalf("session a launch 应该成功: %v", err)
	}
	markActiveStream(t, actor, "a") // 唯一的槽位有人正在看，没有可驱逐的候选

	if _, err := testLaunch(t, actor, "b", appB, nil, 800, 600); err == nil {
		t.Fatal("池子已满且没有可驱逐的候选时，session b 应该被拒绝")
	}

	var stillTracked bool
	runOnActor(t, actor, func(a *daemonActor) {
		_, stillTracked = a.targets["b"]
	})
	if stillTracked {
		t.Fatal("被 capacity_exceeded 拒绝、从没拿到过任何资源的 session 不该继续留在 a.targets 里，" +
			"不然池子紧张期间反复撞上这条路径的不同 session 会让这个 map 无限增长")
	}
}

// TestActorFailedLaunchRemovesSessionFromMap 真实存在的坑（Codex review
// 指出，跟 capacity_exceeded 那条是同一类问题）：launch 失败（目标应用启动
// 后随即退出、Xvnc 死掉等 launchWorker 报错的场景）时，applyLaunchResult
// 只是把 session 放回 phaseIdle、释放槽位，没有把它从 a.targets 里删掉。
// 这条空记录不持有任何 slot/进程，reapIdle/findEvictionCandidate 只处理
// phaseRunning，永远不会碰它——池子紧张期间反复有不同 session 撞上启动
// 失败，a.targets 会无限增长。验证：launch 失败之后，这个 session 不应该
// 继续留在 a.targets 里。
func TestActorFailedLaunchRemovesSessionFromMap(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 293, 16903)

	app := filepath.Join(root, "boom.sh")
	writeExecutable(t, app, "#!/bin/sh\nexit 1\n")

	if _, err := testLaunch(t, actor, "s1", app, nil, 800, 600); err == nil {
		t.Fatal("立刻退出的目标应该报错")
	}

	var stillTracked bool
	runOnActor(t, actor, func(a *daemonActor) {
		_, stillTracked = a.targets["s1"]
	})
	if stillTracked {
		t.Fatal("launch 失败、从没成功持有过任何资源的 session 不该继续留在 a.targets 里，" +
			"不然池子紧张期间反复撞上启动失败的不同 session 会让这个 map 无限增长")
	}
}

// TestActorShutdownNeverOrphansProcessEvenWhenRacingLaunchCompletion 真实
// 存在的坑（Codex review 指出，紧跟着上一轮 shutdownGuard 重做之后发现）：
// shutdownGuard 内部靠 select 在 shutdownCh 和 worker 自己的 done（由
// guard.stop() 关闭）之间二选一——如果 launchWorker 发完成功消息、紧跟着
// 就调用 guard.stop()，而这一刻 shutdownCh 恰好也被关闭，两个 channel
// 同时 ready，select 可能随机选中 done，跳过所有已登记的清理函数，留下
// 孤儿进程。根子是 guard.stop() 调用得太早——它是在"消息刚发进 inbox"这一
// 刻就触发的，而不是"actor 真的把这次结果并入 sessionState"之后，中间有
// 一段真实的处理延迟。验证：让发 shutdown 前的等待时长在一个范围内递增
// 扫描（launchGrace 已经调小，整个 launch 生命周期很短），尽量让至少一轮
// 落在"worker 刚要发完成消息、正准备调用 guard.stop()"这个窗口附近——不管
// 具体是哪一轮、哪一边先到，最终都不应该留下存活的目标进程。
func TestActorShutdownNeverOrphansProcessEvenWhenRacingLaunchCompletion(t *testing.T) {
	for i := 0; i < 30; i++ {
		func() {
			root := setupStubEnv(t)
			actor := newTestActor(t, 4, 400+i, 18000+i)

			targetPidFile := filepath.Join(root, "target.pid")
			app := filepath.Join(root, "app.sh")
			writeExecutable(t, app, "#!/bin/sh\necho $$ > \""+targetPidFile+"\"\nsleep 300\n")

			reply := make(chan launchReply, 1)
			actor.inbox <- launchReq{sessionID: "s1", exec: app, width: 800, height: 600, reply: reply}
			// 延迟时长在 0～87ms 之间递增扫描（launchGrace 已经调小到
			// 50ms，覆盖"worker 还没起步"到"worker 刚发完成功消息"的
			// 整个窗口），尽量让某一轮真的撞上 Codex review 指出的那条
			// 竞态。
			time.Sleep(time.Duration(i*3) * time.Millisecond)
			done := make(chan struct{})
			actor.inbox <- shutdownMsg{done: done}

			select {
			case <-done:
			case <-time.After(3 * time.Second):
				t.Fatalf("第 %d 轮：shutdownMsg 应该能完成，不该超时", i)
			}

			// launch 请求最终会有个结果（成功或失败都可能，取决于跟
			// shutdown 谁先到），排空避免 goroutine 泄漏。
			select {
			case <-reply:
			case <-time.After(1 * time.Second):
			}

			pidRaw, err := waitForFileContent(t, targetPidFile, 1*time.Second)
			if err != nil {
				return // 目标进程还没来得及启动/写 pid，天然没有孤儿风险
			}
			pid, err := strconv.Atoi(strings.TrimSpace(pidRaw))
			if err != nil {
				t.Fatalf("第 %d 轮：解析 pid 失败: %v", i, err)
			}
			if !waitUntil(t, 1*time.Second, func() bool { return !processAlive(pid) }) {
				t.Fatalf("第 %d 轮：目标进程（pid %d）应该已经被杀掉，但还活着——"+
					"shutdown 和 launch 完成撞在了同一时刻，出现孤儿", i, pid)
			}
		}()
	}
}

// TestActorRejectsNewLaunchAfterShutdownBegins 真实存在的坑（Codex review
// 指出）：handleShutdown 杀完 a.targets 里已有的进程之后，起一个 goroutine
// 等 asyncWorkers.Wait() 再 close(m.done)，但这一刻 HTTP 服务器和 actor
// 消息循环都还在正常运行——main.go 的 handleGracefulShutdown 只是发一条
// shutdownMsg、等它完成就直接 os.Exit(0)，从来没有先停掉 http.ListenAndServe。
// 如果这时候一个新的 launchReq 排在 shutdownMsg 后面到达 inbox，仍然会走到
// startLaunchWorker 里 asyncWorkers.Add(1) 那一步；如果 Wait() 恰好在这次
// Add(1) 之前那一刻因为"当时没有在途 worker"而返回、close(m.done) 触发
// main() 走到 os.Exit，这个新起的 Xvnc/目标进程会在它自己的 shutdownGuard
// 来得及收拾之前就被 os.Exit 直接拍死——变成真正在 OS 层面留下的孤儿。
// 验证：shutdownMsg 处理完之后再发一条新 session 的 launchReq，应该立刻
// 收到 shutting_down 错误，且这次请求点名的可执行文件从未被真正拉起过
// （不会产生 pid 文件）。
func TestActorRejectsNewLaunchAfterShutdownBegins(t *testing.T) {
	root := setupStubEnv(t)
	actor := newTestActor(t, 4, 300, 17000)

	pidFile := filepath.Join(root, "target.pid")
	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\necho $$ > \""+pidFile+"\"\nsleep 300\n")

	done := make(chan struct{})
	actor.inbox <- shutdownMsg{done: done}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("shutdownMsg 应该很快完成（没有在途 worker），不该超时")
	}

	_, err := testLaunch(t, actor, "new-after-shutdown", app, nil, 800, 600)
	if err == nil {
		t.Fatal("shutdown 已经开始之后，新 session 的 launchReq 应该被拒绝，不能继续拉起新进程")
	}
	var apiErr *apiError
	if !asAPIError(err, &apiErr) || apiErr.Code != "shutting_down" {
		t.Fatalf("应该收到 shutting_down 错误，实际: %v", err)
	}
	if _, statErr := os.Stat(pidFile); statErr == nil {
		t.Fatal("shutdown 之后的新 launch 不该真的拉起目标进程——pid 文件不该存在")
	}
}

// TestActorRejectsWebsockifyRestartAfterShutdownBegins 跟上一条同一个坑的
// 另一条路径：handleStreamInfo 懒重启 websockify 也是独立的
// asyncWorkers.Add(1) 来源，必须单独挡，不能只挡 launch 那一条（Codex
// review 原话："launch and stream requests"）。验证 shutdown 开始之后，
// 一个尚未真正建立 /stream 连接、websockify 已死的 running session 收到
// streamInfoReq 时会被立刻拒绝，不会真的再拉起一个 websockify 进程。
func TestActorRejectsWebsockifyRestartAfterShutdownBegins(t *testing.T) {
	root := setupStubEnv(t)
	setupWebsockifyStub(t, root)
	actor := newTestActor(t, 4, 301, 17010)

	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\nsleep 300\n")
	if _, err := testLaunch(t, actor, "s1", app, nil, 800, 600); err != nil {
		t.Fatalf("launch 应该成功: %v", err)
	}

	// 直接把 shuttingDown 标记拨成 true，不走真实的 shutdownMsg 杀进程
	// 流程——目标/Xvnc 被真正杀掉之后，它们各自的退出监听 goroutine 会
	// 异步发 targetExitedMsg/xvncExitedMsg 给 actor，可能先于本测试紧接着
	// 发的 streamInfoReq 被处理、把 session 转入收尾状态，让这条测试变得
	// 时序敏感、偶发失败于一个本测试根本不关心的路径。这里只想验证
	// handleStreamInfo 里那道 shuttingDown 检查本身，用 runOnActor 直接
	// 操纵标记位是确定性的写法。
	runOnActor(t, actor, func(a *daemonActor) { a.shuttingDown = true })

	streamReply := make(chan streamInfoReply, 1)
	actor.inbox <- streamInfoReq{sessionID: "s1", reply: streamReply}
	res := <-streamReply
	if res.err == nil {
		t.Fatal("shutdown 已经开始之后，streamInfoReq 应该被拒绝，不能再拉起新的 websockify")
	}
	var apiErr *apiError
	if !asAPIError(res.err, &apiErr) || apiErr.Code != "shutting_down" {
		t.Fatalf("应该收到 shutting_down 错误，实际: %v", res.err)
	}
}
