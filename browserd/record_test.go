package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// 录屏用来让用户看清测试证据，不能复用观看流的「标清」压缩思路。更不能把真实页面
// 缩进一个固定画布再补黑边——文件标称分辨率很高，真正承载文字的像素却被浪费了。
func TestRecordingQualityProfilePreservesTextWithoutBlackBars(t *testing.T) {
	if recordCaptureMax < 2560 {
		t.Errorf("录屏采集上限过低: %d，2x 桌面超采样会被提前缩小", recordCaptureMax)
	}
	if recordQuality < 85 {
		t.Errorf("录屏 JPEG 质量过低: %d，网页文字会在封盘前已经发虚", recordQuality)
	}
	if recordCRF > 23 {
		t.Errorf("录屏 H.264 CRF 过高: %d，二次有损编码会继续损伤文字", recordCRF)
	}
	if recordGOP > recordOutFPS*20 {
		t.Errorf("录屏关键帧间隔过长: %d 帧，拖动回看最多应解码 20 秒", recordGOP)
	}

	outW, outH := outputSize(2560, 1600)
	if outW != 1280 || outH != 800 {
		t.Fatalf("2x 桌面帧应等比输出为 1280x800，实际 %dx%d", outW, outH)
	}
	filter := encodeFilter(outW, outH)
	for _, want := range []string{"scale=1280:800", "flags=lanczos", "format=yuv420p"} {
		if !strings.Contains(filter, want) {
			t.Errorf("输出画布过滤器 %q 缺少 %q", filter, want)
		}
	}
	for _, forbidden := range []string{"pad=", "crop="} {
		if strings.Contains(filter, forbidden) {
			t.Errorf("输出画布过滤器 %q 不得包含 %q", filter, forbidden)
		}
	}
	if w, h := outputSize(1170, 2532); w != 590 || h != 1280 {
		t.Errorf("手机帧应保持竖屏比例且最长边 1280，实际 %dx%d", w, h)
	}
}

func frames(sizes [][2]int, offsets ...time.Duration) []frameMeta {
	base := time.Unix(0, 0)
	out := make([]frameMeta, len(offsets))
	for i, d := range offsets {
		w, h := 1280, 800
		if i < len(sizes) {
			w, h = sizes[i][0], sizes[i][1]
		}
		out[i] = frameMeta{path: "f.jpg", at: base.Add(d), w: w, h: h}
	}
	return out
}

// 空闲间隙截断是省体积的主要手段，钳位错了整个成本模型就不成立。
func TestFrameDurationsClamp(t *testing.T) {
	got := frameDurations(frames(nil,
		0,                      // 到下一帧 10ms → 钳到下限
		10*time.Millisecond,    // 到下一帧 200ms → 原样
		210*time.Millisecond,   // 到下一帧 30s（智能体在等页面）→ 钳到上限
		30210*time.Millisecond, // 末帧
	))
	want := []float64{recordMinFrameSec, 0.2, recordMaxFrameSec, recordTailFrameSec}
	if len(got) != len(want) {
		t.Fatalf("帧数不符: %d != %d", len(got), len(want))
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("第 %d 帧时长 = %v，期望 %v", i, got[i], want[i])
		}
	}
}

// concat demuxer 的既定行为：最后一个 file 的 duration 不生效，必须重复该文件，
// 否则末帧只占一个输出帧时间、结尾一闪而过。
func TestConcatListRepeatsLastFrame(t *testing.T) {
	list := concatList(frames(nil, 0, time.Second))
	lines := strings.Split(strings.TrimSpace(list), "\n")
	if n := strings.Count(list, "file '"); n != 3 {
		t.Fatalf("2 帧应产出 3 条 file 指令，实际 %d:\n%s", n, list)
	}
	if last := lines[len(lines)-1]; !strings.HasPrefix(last, "file ") {
		t.Errorf("清单应以不带 duration 的 file 收尾，实际 %q", last)
	}
	if concatList(nil) != "" {
		t.Error("空帧列表应产出空清单")
	}
}

// 同比例视口也可能因 DPR 改变而产生不同 JPEG 尺寸，编码前仍需按尺寸分段。
func TestSplitBySize(t *testing.T) {
	in := frames([][2]int{{1280, 800}, {1280, 800}, {2560, 1600}, {1280, 800}},
		0, time.Second, 2*time.Second, 3*time.Second)
	parts := splitBySize(in)
	if len(parts) != 3 {
		t.Fatalf("尺寸变了两次应切成 3 段，实际 %d", len(parts))
	}
	if len(parts[0]) != 2 || len(parts[1]) != 1 || len(parts[2]) != 1 {
		t.Errorf("分段长度不符: %d/%d/%d", len(parts[0]), len(parts[1]), len(parts[2]))
	}
	if len(splitBySize(nil)) != 0 {
		t.Error("空帧列表不应产出分段")
	}
}

// 编码是按相同比例、不同像素尺寸分段做的，每段末帧拿固定尾帧时长。上报时长必须按同样的分段算，
// 否则会少报（每次尺寸变化最多差 0.46 秒），用户拿到的长度对不上实际视频。
func TestTotalVideoSecondsCountsEachSegmentTail(t *testing.T) {
	// 3 帧：前两帧 1280x800，第三帧变成同一比例的 2560x1600 → 切成 2 段。
	in := frames([][2]int{{1280, 800}, {1280, 800}, {2560, 1600}},
		0, 100*time.Millisecond, 140*time.Millisecond)

	// 合并算：帧0=0.1、帧1=0.04、帧2=尾帧0.5
	merged := videoSeconds(in)
	// 分段算：段一 帧0=0.1 + 帧1=尾帧0.5；段二 帧2=尾帧0.5
	want := 0.1 + recordTailFrameSec + recordTailFrameSec
	got := totalVideoSeconds(in)

	if diff := got - want; diff > 1e-9 || diff < -1e-9 {
		t.Errorf("总时长 = %v，期望 %v", got, want)
	}
	if got <= merged {
		t.Errorf("分段算应该比合并算长（少报的正是分段尾帧）：%v vs %v", got, merged)
	}

	// 单一尺寸时两者必须一致，否则常规录制的时长会被改坏。
	same := frames(nil, 0, 100*time.Millisecond, 200*time.Millisecond)
	if totalVideoSeconds(same) != videoSeconds(same) {
		t.Error("只有一段时，分段算与合并算应当相等")
	}
}

func TestSameAspectRejectsRecordingRatioChanges(t *testing.T) {
	if !sameAspect(1280, 800, 2560, 1600) {
		t.Error("同一 16:10 视口只改变 DPR 时应该继续录制")
	}
	if !sameAspect(1280, 800, 1279, 800) {
		t.Error("JPEG 的一个像素取整误差不应误停录屏")
	}
	if sameAspect(1280, 800, 390, 844) {
		t.Error("桌面切手机会改变宽高比，必须在异常帧写入前结束录屏")
	}
}

// TestOverLimitDetectsTakeover 覆盖录制主循环自己发现"这个会话被接管了"这条
// 新的自愈路径（跟"录太久""太久没画面"复用同一套 overLimit 机制，见
// record.go 的注释）：会话被接管后，overLimit 应该判定超限，触发跟另外两个
// 上限一样的收尾流程——不再需要 ManualControlStart 主动去调用停止逻辑，也不
// 需要跨 handler 加锁（那套机制这次改动整个删掉了，见 human_control.go）。
func TestOverLimitDetectsTakeover(t *testing.T) {
	resetManualControl(t)
	r := &recorder{session: "sess-overlimit", started: time.Now(), lastFrame: time.Now()}
	if reason, over := r.overLimit(); over {
		t.Fatalf("没有接管时不该判定超限，got reason=%q", reason)
	}
	manualControl.start("sess-overlimit", "ctrl-1")
	reason, over := r.overLimit()
	if !over {
		t.Fatal("会话被接管后 overLimit 应该判定超限，触发录制自行收尾")
	}
	if reason == "" {
		t.Error("超限原因不该是空字符串")
	}
}

// TestFinalizeRecordsErrorForRecordingStatus 覆盖 finalize() 统一记录封盘失败
// 这条路径——不管失败是被接管、超限还是主动 stop 触发的，都要能被
// recordingStatus() 看到（见 TestRecordingStatusSurfacesAndClearsFinalizeError）。
// 用没有任何帧触发 encodeAll 的必然失败（"没有录到任何画面"），不需要真的让
// ffmpeg 出错。
func TestFinalizeRecordsErrorForRecordingStatus(t *testing.T) {
	const session = "sess-finalize-fail"
	recordingFinalizeErrMu.Lock()
	delete(recordingFinalizeErrors, session)
	recordingFinalizeErrMu.Unlock()
	t.Cleanup(func() {
		recordingFinalizeErrMu.Lock()
		delete(recordingFinalizeErrors, session)
		recordingFinalizeErrMu.Unlock()
	})

	r := &recorder{
		session:  session,
		dir:      t.TempDir(),
		path:     filepath.Join(t.TempDir(), "clip.mp4"),
		finished: make(chan struct{}),
		// frames 特意留空：encodeAll 对空帧列表必然返回"没有录到任何画面"，
		// 不需要真的调 ffmpeg 才能测到失败路径。
	}
	r.finalize()

	recordingFinalizeErrMu.Lock()
	errMsg, ok := recordingFinalizeErrors[session]
	recordingFinalizeErrMu.Unlock()
	if !ok {
		t.Fatal("finalize() 失败时应该把错误记进 recordingFinalizeErrors")
	}
	if !strings.Contains(errMsg, "没有录到任何画面") {
		t.Errorf("记录的错误应该是真实的封盘错误，got %q", errMsg)
	}
}

// TestRecordingStatusSurfacesFinalizeErrorWithoutClearing 覆盖 recordingStatus()/
// withFinalizeError 投递封盘失败信号这一半——它是 chrome record status 和
// 镜像 WS 心跳每秒一次 pong 共用的出口，不依赖接管状态、不依赖任何特定心跳，
// 这正是这次改动想要的可靠性（Codex review 抓到：之前只在 ManualControlStart
// 下一次调用里捎带上报，用户退出接管后就再没有请求能来取这个错误了）。
//
// recordingStatus() 本身不清除：清除挪到 clearFinalizeError，由确认投递成功
// 的调用方显式调用（见 screencast.go 的 ping 处理和 RecordStatus）——不然
// 镜像 WS 恰好在断线重连、写失败，这条错误会在没人真正看到的情况下永久消失
// （Codex review 二轮又抓到的真实 bug，见 TestClearFinalizeErrorIsExplicit）。
// 重复调用 recordingStatus() 应该重复看到同一条错误，直到有人显式清除。
func TestRecordingStatusSurfacesFinalizeErrorWithoutClearing(t *testing.T) {
	const session = "sess-status-fail"
	recordingFinalizeErrMu.Lock()
	recordingFinalizeErrors[session] = "模拟封盘失败"
	recordingFinalizeErrMu.Unlock()
	t.Cleanup(func() {
		recordingFinalizeErrMu.Lock()
		delete(recordingFinalizeErrors, session)
		recordingFinalizeErrMu.Unlock()
	})

	status := recordingStatus(session)
	if status["recording"] != false {
		t.Fatalf("没有活跃录制时 recording 应该是 false，got %v", status["recording"])
	}
	if status["finalize_error"] != "模拟封盘失败" {
		t.Fatalf("应该带上封盘失败信息，got %v", status["finalize_error"])
	}

	status2 := recordingStatus(session)
	if status2["finalize_error"] != "模拟封盘失败" {
		t.Fatalf("没有显式清除之前，重复查询应该继续看到同一条错误，got %v", status2["finalize_error"])
	}

	clearFinalizeError(session, "模拟封盘失败")
	status3 := recordingStatus(session)
	if _, ok := status3["finalize_error"]; ok {
		t.Fatal("显式清除之后不该再出现")
	}
}

// TestClearFinalizeErrorSkipsMismatchedValue 覆盖 Codex review 抓到的真实
// bug：finalize() 会先把 recorder 从 recActive 摘掉再写错误，这个窗口足够
// 让一段新录制立刻开始又立刻失败，把 recordingFinalizeErrors[session] 覆盖
// 成一条谁都还没投递过的新错误。这时候上一次查询确认投递成功、调用
// clearFinalizeError 时带的还是旧错误文案，不该把内存里这条更新的错误也
// 删掉。
func TestClearFinalizeErrorSkipsMismatchedValue(t *testing.T) {
	const session = "sess-clear-mismatch"
	recordingFinalizeErrMu.Lock()
	recordingFinalizeErrors[session] = "旧错误"
	recordingFinalizeErrMu.Unlock()
	t.Cleanup(func() {
		recordingFinalizeErrMu.Lock()
		delete(recordingFinalizeErrors, session)
		recordingFinalizeErrMu.Unlock()
	})

	// 模拟"投递旧错误期间，一段新录制立刻失败覆盖掉了它"：
	recordingFinalizeErrMu.Lock()
	recordingFinalizeErrors[session] = "新错误"
	recordingFinalizeErrMu.Unlock()

	clearFinalizeError(session, "旧错误")

	recordingFinalizeErrMu.Lock()
	errMsg, ok := recordingFinalizeErrors[session]
	recordingFinalizeErrMu.Unlock()
	if !ok {
		t.Fatal("值不匹配时不该删掉，新错误还没投递过")
	}
	if errMsg != "新错误" {
		t.Fatalf("内存里应该还是那条没投递过的新错误，got %q", errMsg)
	}
}

// TestRecordingStatusSurfacesFinalizeErrorDuringNewRecording 覆盖 Codex review
// 抓到的真实 bug：上一段录制封盘失败后，如果没人查过一次状态就又开始了一段
// 新录制，之前那条错误会被"有录制在跑"这个分支绕过 withFinalizeError、一直
// 攒着——等到这段新录制自己结束才可能报出来，看起来像是这段新录制的、或者
// 被这段新的封盘失败覆盖掉。有录制在跑时也要把挂起的 finalize_error 带上。
func TestRecordingStatusSurfacesFinalizeErrorDuringNewRecording(t *testing.T) {
	const session = "sess-status-active-with-pending-error"
	recordingFinalizeErrMu.Lock()
	recordingFinalizeErrors[session] = "上一段录制封盘失败"
	recordingFinalizeErrMu.Unlock()
	t.Cleanup(func() {
		recordingFinalizeErrMu.Lock()
		delete(recordingFinalizeErrors, session)
		recordingFinalizeErrMu.Unlock()
		recMu.Lock()
		delete(recActive, recordSessionKey(session))
		recMu.Unlock()
	})

	recMu.Lock()
	recActive[recordSessionKey(session)] = &recorder{
		session:   session,
		path:      "clip.mp4",
		started:   time.Now(),
		capturing: true,
	}
	recMu.Unlock()

	status := recordingStatus(session)
	if status["recording"] != true {
		t.Fatalf("新录制正在跑，recording 应该是 true，got %v", status["recording"])
	}
	if status["finalize_error"] != "上一段录制封盘失败" {
		t.Fatalf("即使有新录制在跑，也该把上一段挂起的封盘失败带上，got %v", status["finalize_error"])
	}

	status2 := recordingStatus(session)
	if status2["finalize_error"] != "上一段录制封盘失败" {
		t.Fatalf("没有显式清除之前，重复查询应该继续看到同一条错误，got %v", status2["finalize_error"])
	}

	clearFinalizeError(session, "上一段录制封盘失败")
	status3 := recordingStatus(session)
	if _, ok := status3["finalize_error"]; ok {
		t.Fatal("显式清除之后不该再出现")
	}
}

// 前台标签是进程级共享的，写它的地方有很多。录制在**读**的这一侧判一次归属，
// 这一类"别的会话把前台抢走了"的问题就到此为止，不必逐个给写入方加会话作用域。
func TestForeignTab(t *testing.T) {
	old := ownersFile
	ownersFile = filepath.Join(t.TempDir(), "owners.json")
	oldOwners := tabOwners
	tabOwners = loadOwners()
	t.Cleanup(func() { ownersFile, tabOwners = old, oldOwners })

	tabOwners.claim("tab-a", "sess-A")
	tabOwners.claim("tab-b", "sess-B")

	if foreignTab("sess-A", "tab-a") {
		t.Error("自己的标签不该被判成别人的")
	}
	if !foreignTab("sess-A", "tab-b") {
		t.Error("别的会话的标签必须排除——否则录屏会混进别人的页面")
	}
	// 判据故意宽松：只排除"证明是别人的"。
	if foreignTab("sess-A", "tab-unclaimed") {
		t.Error("无主标签（页面弹窗还没被收养）不该排除，否则最该录的时候停下")
	}
	if foreignTab("", "tab-b") {
		t.Error("匿名调试路径不做归属过滤")
	}
}

// 归属必须在流式过程中反复复查，不能只在附着前判一次：newTab 先 markFront、handler
// 后 claim，所以刚附着时标签可能还无主，随后才归了别人——那一刻前台 id 根本没变。
func TestShouldDetachRechecksOwnership(t *testing.T) {
	old := ownersFile
	ownersFile = filepath.Join(t.TempDir(), "owners.json")
	oldOwners := tabOwners
	tabOwners = loadOwners()
	t.Cleanup(func() { ownersFile, tabOwners = old, oldOwners })

	rec := &recorder{session: "sess-A"}
	markFront("tab-new")

	// 刚 markFront、还没登记归属：无主，照录。
	if rec.shouldDetach("tab-new") {
		t.Fatal("无主的前台标签应该继续录（判据宽松，见 foreignTab）")
	}
	// 另一个会话认领了它——前台 id 没变，但必须断开。
	tabOwners.claim("tab-new", "sess-B")
	if !rec.shouldDetach("tab-new") {
		t.Error("标签中途被别的会话认领后必须断开，否则会一路录着别人的页面")
	}
	// 前台切走同样要断开。
	rec2 := &recorder{session: "sess-A"}
	markFront("tab-other")
	if !rec2.shouldDetach("tab-new") {
		t.Error("前台切走后必须断开")
	}
}

// chrome-cli 靠它决定要不要前置标签，必须按会话回答：报全局的话，A 在录屏会让同容器
// 里无头运行的 B 也去抢全局前台，把 A 的录屏拽到 B 的无关页面上。
func TestSessionHasActiveRecordingIsScoped(t *testing.T) {
	rec := &recorder{wake: make(chan struct{}, 1), started: time.Now(), capturing: true}
	recMu.Lock()
	recActive["sess-A"] = rec
	recMu.Unlock()
	t.Cleanup(func() {
		recMu.Lock()
		delete(recActive, "sess-A")
		recMu.Unlock()
	})

	if !sessionHasActiveRecording("sess-A") {
		t.Error("自己在录应该报 true")
	}
	if sessionHasActiveRecording("sess-B") {
		t.Error("别人在录不该让本会话也去抢前台")
	}
	if !hasActiveRecording() {
		t.Error("全局视图仍应看到有录制在进行（idleReaper 据此不回收 Chrome）")
	}
	if got := recordingStatus("sess-A")["recording"]; got != true {
		t.Errorf("镜像心跳应看到本会话正在录屏，实际 %v", got)
	}
	if got := recordingStatus("sess-B")["recording"]; got != false {
		t.Errorf("镜像心跳不应看到其他会话的录屏，实际 %v", got)
	}

	// recorder 在 ffmpeg 封盘结束前仍留在 recActive，保证并发 stop 能等到同一份结果；
	// 但采集一停，前端状态和 Chrome 保活/前置判断都应立即结束，不能继续显示增长的计时。
	rec.setReason("开始封盘")
	if got := recordingStatus("sess-A")["recording"]; got != false {
		t.Errorf("停止采集后应立即隐藏录屏状态，实际 %v", got)
	}
	if sessionHasActiveRecording("sess-A") || hasActiveRecording() {
		t.Error("仅在封盘的 recorder 不应再被视为正在采集")
	}
}

func TestResolveRecordPath(t *testing.T) {
	root := "/root"
	cases := []struct {
		name, in, want string
		wantErr        bool
	}{
		{name: "补 mp4 后缀", in: "/root/测试/用例3", want: "/root/测试/用例3.mp4"},
		{name: "已有后缀不动", in: "/root/a.mp4", want: "/root/a.mp4"},
		{name: "大写后缀也算", in: "/root/a.MP4", want: "/root/a.MP4"},
		{name: "规整 . 与 ..", in: "/root/x/../a.mp4", want: "/root/a.mp4"},
		{name: "相对路径拒绝", in: "a.mp4", wantErr: true},
		{name: "空路径拒绝", in: "  ", wantErr: true},
		{name: "root 外拒绝", in: "/etc/passwd.mp4", wantErr: true},
		{name: "越界的 .. 拒绝", in: "/root/../etc/x.mp4", wantErr: true},
		// 补后缀必须在包含校验**之后**：反过来 "/root" 会先变成 "/root.mp4"，
		// 那是 root 的兄弟路径，校验就形同虚设。
		{name: "root 自身拒绝", in: "/root", wantErr: true},
		{name: "root 的兄弟路径拒绝", in: "/rootx/a.mp4", wantErr: true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := resolveRecordPath(root, c.in)
			if c.wantErr {
				if err == nil {
					t.Fatalf("应报错，实际得到 %q", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("不该报错: %v", err)
			}
			if got != c.want {
				t.Errorf("= %q，期望 %q", got, c.want)
			}
		})
	}
}

// 根目录也能当录屏根（BROWSERD_RECORD_ROOT=/ 的部署）。
func TestResolveRecordPathRootIsSlash(t *testing.T) {
	got, err := resolveRecordPath("/", "/data/a")
	if err != nil || got != "/data/a.mp4" {
		t.Fatalf("= %q, %v", got, err)
	}
	if _, err := resolveRecordPath("/", "/"); err == nil {
		t.Error("根目录自身应被拒绝")
	}
}

// BROWSERD_RECORD_TMP 是可配置的，有人把它设成 /tmp 很自然。清扫只能碰自己建的目录，
// 否则会连 browserd 的 token、chrome-cli 的 socket 一起删光。
func TestCleanRecordTmpOnlyRemovesOwnDirs(t *testing.T) {
	dir := t.TempDir()
	old := recordTmpRoot
	recordTmpRoot = dir
	t.Cleanup(func() { recordTmpRoot = old })

	mine := filepath.Join(dir, recordTmpPrefix+"abc123")
	theirs := filepath.Join(dir, "chrome-cli")
	// 同前缀但不是我们建的：光用 "rec-" 当前缀时，共享目录里这种名字会被误删。
	lookalike := filepath.Join(dir, "rec-build-cache")
	for _, d := range []string{mine, theirs, lookalike} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	stray := filepath.Join(dir, "browserd-token")
	if err := os.WriteFile(stray, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}

	cleanRecordTmp()

	if _, err := os.Stat(mine); !os.IsNotExist(err) {
		t.Error("自己建的临时目录应被清掉")
	}
	for _, keep := range []string{theirs, stray, lookalike} {
		if _, err := os.Stat(keep); err != nil {
			t.Errorf("不该动 %s: %v", keep, err)
		}
	}
}

// 切标签后紧跟的那条命令几十毫秒就执行完了，只靠每秒轮询会漏掉切换后的第一个交互
// ——而那正是录屏本该证明的东西。markFront 是 browserd 里唯一的前置写入点，必须由它
// 立刻推给录制。
func TestMarkFrontWakesRecorder(t *testing.T) {
	rec := &recorder{wake: make(chan struct{}, 1)}
	recMu.Lock()
	recActive["sess-wake"] = rec
	recMu.Unlock()
	t.Cleanup(func() {
		recMu.Lock()
		delete(recActive, "sess-wake")
		recMu.Unlock()
	})

	markFront("tab-wake-1")
	select {
	case <-rec.wake:
	default:
		t.Fatal("前台变了应该立刻推醒录制，而不是等下一次轮询")
	}

	// 前台没变就不推：否则每个动词都往槽里塞一次，唤醒信号失去意义。
	markFront("tab-wake-1")
	select {
	case <-rec.wake:
		t.Error("前台没变不该推送")
	default:
	}
}

// TestRecordStatusClearsFinalizeErrorAfterDelivering 覆盖 RecordStatus 这条
// REST 路径确实在返回响应后显式清掉了 finalize_error——不像 screencast.go 的
// WS ping 那样需要等确认写成功才清（HTTP 响应体写进 ResponseWriter 就是这次
// 请求的全部意义，不存在"写失败但调用方无感知"的中间地带），但既然
// recordingStatus() 本身已经改成不清除，这一步必须由 RecordStatus 自己补上，
// 不然错误会一直卡在内存里报不完。
func TestRecordStatusClearsFinalizeErrorAfterDelivering(t *testing.T) {
	const session = "sess-status-rest-fail"
	recordingFinalizeErrMu.Lock()
	recordingFinalizeErrors[session] = "模拟封盘失败"
	recordingFinalizeErrMu.Unlock()
	t.Cleanup(func() {
		recordingFinalizeErrMu.Lock()
		delete(recordingFinalizeErrors, session)
		recordingFinalizeErrMu.Unlock()
	})

	req := httptest.NewRequest(http.MethodGet, "/record?session="+session, nil)
	rec := httptest.NewRecorder()
	RecordStatus(rec, req)
	if !strings.Contains(rec.Body.String(), "模拟封盘失败") {
		t.Fatalf("响应应该带上封盘失败信息，got %s", rec.Body.String())
	}

	recordingFinalizeErrMu.Lock()
	_, stillThere := recordingFinalizeErrors[session]
	recordingFinalizeErrMu.Unlock()
	if stillThere {
		t.Fatal("响应已经带出错误信息，内存里的这条记录应该被清掉")
	}
}

// TestRecordStartRejectsWhenManualControlActive 复现 Codex review 抓到的真实
// 竞态：ManualControlStart 只在"接管开始那一刻"体面收尾了当时已有的录制，挡不住
// 接管期间才发起的新录制——chrome-cli 的 record 动词走独立分发路径，不经过
// require_no_human_control。RecordStart 必须自己独立校验接管状态，且要排在最前面
// （连 ffmpeg 检查都要之前）拒绝——不能等前置到标签之后才发现晚了（那时已经把
// 用户正在看的标签顶掉了），也不该依赖沙盒里有没有装 ffmpeg 才能测到这条路径。
func TestRecordStartRejectsWhenManualControlActive(t *testing.T) {
	resetManualControl(t)
	manualControl.start("sess-a", "ctrl-1")

	req := httptest.NewRequest(http.MethodPost, "/record/start?session=sess-a", strings.NewReader(`{}`))
	rec := httptest.NewRecorder()
	RecordStart(rec, req)

	if rec.Code != http.StatusConflict {
		t.Fatalf("接管中开始录制应该返回 409，got %d: %s", rec.Code, rec.Body.String())
	}
}

// 空会话号是本机调试路径，归到匿名桶，别让所有匿名请求互相顶掉。
func TestRecordSessionKey(t *testing.T) {
	if recordSessionKey("") == recordSessionKey("sess-1") {
		t.Error("匿名桶不应与具名会话冲突")
	}
	if got := recordSessionKey("sess-1"); got != "sess-1" {
		t.Errorf("具名会话应原样返回，得到 %q", got)
	}
}
