package main

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestManualControlStartMarksSessionActive(t *testing.T) {
	r := &manualControlRegistry{sessions: map[string]map[string]time.Time{}}
	r.start("sess-a", "ctrl-1")
	if !r.active("sess-a") {
		t.Fatal("start 之后该会话应该判定为人工驾驶中")
	}
}

func TestManualControlStopClearsSessionActive(t *testing.T) {
	r := &manualControlRegistry{sessions: map[string]map[string]time.Time{}}
	r.start("sess-a", "ctrl-1")
	r.stop("sess-a", "ctrl-1")
	if r.active("sess-a") {
		t.Fatal("stop 之后该会话不该再判定为人工驾驶中")
	}
}

// TestManualControlIsPerSession 是这次改动的核心不变量：接管粒度是会话级，不是
// 标签级——A 会话接管不该影响 B 会话，这跟旧版本"按标签互不冲突"不是一回事，
// 是全新的、更严格的隔离边界（同一会话内所有标签一视同仁地暂停）。
func TestManualControlIsPerSession(t *testing.T) {
	r := &manualControlRegistry{sessions: map[string]map[string]time.Time{}}
	r.start("sess-a", "ctrl-1")
	if r.active("sess-b") {
		t.Fatal("会话 A 接管不该波及会话 B")
	}
}

// TestManualControlAnyActiveSeesOtherSessions 是 anyActive 跟 active 的核心
// 区别：active 是会话粒度（TestManualControlIsPerSession 锁定的隔离边界），
// anyActive 反过来要能看到任意会话——供 ShutdownHandler 这类影响全部会话共用
// 的 Chrome 进程的操作使用（持久沙盒下同一用户的另一个并发会话正在接管时，
// 这次请求发起方自己的会话没在接管，也必须挡住，见 browser.go 的注释）。
func TestManualControlAnyActiveSeesOtherSessions(t *testing.T) {
	r := &manualControlRegistry{sessions: map[string]map[string]time.Time{}}
	if r.anyActive() {
		t.Fatal("没有任何会话接管时 anyActive 应该是 false")
	}
	r.start("sess-a", "ctrl-1")
	if !r.anyActive() {
		t.Fatal("会话 A 接管中，anyActive 应该是 true")
	}
	if r.active("sess-b") {
		t.Fatal("健全性检查：active 仍然是会话粒度，B 自己没接管")
	}
	r.stop("sess-a", "ctrl-1")
	if r.anyActive() {
		t.Fatal("所有会话都解除接管后，anyActive 应该回到 false")
	}
}

// TestManualControlAnyActiveIgnoresExpiredLeases 确认 anyActive 也会像 active
// 一样清掉过期租约，不会因为一个早就过期没清的会话就永远判真。
func TestManualControlAnyActiveIgnoresExpiredLeases(t *testing.T) {
	r := &manualControlRegistry{sessions: map[string]map[string]time.Time{}}
	r.start("sess-a", "ctrl-1")
	r.sessions["sess-a"]["ctrl-1"] = time.Now().Add(-manualControlLeaseTTL - time.Second)
	if r.anyActive() {
		t.Fatal("租约已过期，anyActive 不该判定为接管中")
	}
	if len(r.sessions) != 0 {
		t.Fatal("过期租约应该被顺手清掉")
	}
}

// TestManualControlEmptySessionBucketsAnonymous 确认空 session 归到匿名桶，
// 跟 record.go 的 recordSessionKey 同一个理由：本机调试用的多个匿名请求不会
// 互相顶掉彼此的接管状态判断（这里体现为：空 session 的 active 判断是自洽的，
// 不会被其它 key 干扰）。
func TestManualControlEmptySessionBucketsAnonymous(t *testing.T) {
	r := &manualControlRegistry{sessions: map[string]map[string]time.Time{}}
	r.start("", "ctrl-1")
	if !r.active("") {
		t.Fatal("空 session start 之后，同样传空 session 查询应该判定为人工驾驶中")
	}
	if r.active("sess-a") {
		t.Fatal("匿名桶不该波及具名会话")
	}
}

// TestManualControlSurvivesOneOfTwoControllersExiting 复现 Codex review 抓到的
// 真实 bug：同一会话开着两个浏览器窗口/标签页（两个不同的 controller）都点了
// 接管，任一窗口退出接管时，会话对另一个仍在接管的窗口必须继续判定为人工驾驶
// 中——不能因为一个窗口走了就让 agent 恢复操作，跟还在盯着屏幕的另一个窗口打架。
func TestManualControlSurvivesOneOfTwoControllersExiting(t *testing.T) {
	r := &manualControlRegistry{sessions: map[string]map[string]time.Time{}}
	r.start("sess-a", "ctrl-window-a")
	r.start("sess-a", "ctrl-window-b")
	r.stop("sess-a", "ctrl-window-a")
	if !r.active("sess-a") {
		t.Fatal("窗口 B 还在接管，会话不该判定为已解除")
	}
	r.stop("sess-a", "ctrl-window-b")
	if r.active("sess-a") {
		t.Fatal("两个窗口都退出后，会话应该判定为已解除")
	}
}

// TestManualControlStartIsIdempotentPerController 复现 Codex review 三轮抓到的
// 真实 bug：前端请求到达 browserd 但响应丢失/超时时会重试同一次逻辑 start——
// 如果用计数，同一个 controller 重复 start 会被算成两次，之后一次真实的退出
// 接管只减一次，会话永久卡在"接管中"。集合语义下同一个 controller 重复
// start/stop 必须是幂等的（加两次等于加一次）。
func TestManualControlStartIsIdempotentPerController(t *testing.T) {
	r := &manualControlRegistry{sessions: map[string]map[string]time.Time{}}
	r.start("sess-a", "ctrl-1")
	r.start("sess-a", "ctrl-1") // 模拟重试：同一个 controller 重复 start
	r.start("sess-a", "ctrl-1")
	r.stop("sess-a", "ctrl-1") // 一次真实的退出接管
	if r.active("sess-a") {
		t.Fatal("同一 controller 重复 start 应该是幂等的，一次 stop 就该完全解除")
	}
}

func TestManualControlStopIsIdempotent(t *testing.T) {
	r := &manualControlRegistry{sessions: map[string]map[string]time.Time{}}
	r.stop("sess-a", "ctrl-1")
	r.stop("sess-a", "ctrl-1")
	r.start("sess-a", "ctrl-1")
	if !r.active("sess-a") {
		t.Fatal("多余的 stop 不该污染下一次真正的 start")
	}
	r.stop("sess-a", "ctrl-1")
	if r.active("sess-a") {
		t.Fatal("配平的 start/stop 之后应该判定为未接管")
	}
}

// TestManualControlLeaseExpiresWithoutRenewal 复现 Codex review 抓到的真实
// bug：用户关标签页/刷新页面时 React 的 unmount 清理不保证跑，就算跑了，
// 页面卸载期间一个普通 fetch 也不保证发得出去——纯靠"退出时发 stop"这个
// 信号不可靠，是最日常的"用完关标签页"就会踩到的场景，不是罕见的崩溃。
// 租约超过 TTL 没续约就该自动过期，不需要等一个可能永远不会到达的 stop。
//
// 直接操纵内部 map 而不是真的 time.Sleep(26 * time.Second)：仓库约定单元
// 测试禁止用长 sleep 等状态变化（见 CLAUDE.md 测试并行约定），改用注入一个
// 已经过期的时间戳。
func TestManualControlLeaseExpiresWithoutRenewal(t *testing.T) {
	r := &manualControlRegistry{sessions: map[string]map[string]time.Time{}}
	r.start("sess-a", "ctrl-1")
	r.sessions["sess-a"]["ctrl-1"] = time.Now().Add(-manualControlLeaseTTL - time.Second)
	if r.active("sess-a") {
		t.Fatal("租约已过期还没续约，应该判定为未接管")
	}
	if _, ok := r.sessions["sess-a"]; ok {
		t.Error("active() 顺手应该把过期的 session 从 map 里清掉，不占地方")
	}
}

// TestManualControlRenewalResetsLease 确认续约（重复 start）会刷新过期时间，
// 不是只在第一次 start 时记一次就再也不更新——否则前端定期心跳也救不回来。
func TestManualControlRenewalResetsLease(t *testing.T) {
	r := &manualControlRegistry{sessions: map[string]map[string]time.Time{}}
	r.start("sess-a", "ctrl-1")
	r.sessions["sess-a"]["ctrl-1"] = time.Now().Add(-manualControlLeaseTTL + time.Second) // 快过期了
	r.start("sess-a", "ctrl-1")                                                           // 续约
	if !r.active("sess-a") {
		t.Fatal("续约后不该判定为过期")
	}
	if seen := r.sessions["sess-a"]["ctrl-1"]; time.Since(seen) > time.Second {
		t.Errorf("续约应该刷新时间戳到当前时刻，实际还是 %v 之前的旧值", time.Since(seen))
	}
}

// TestManualControlOneExpiredControllerDoesNotAffectAnother 确认过期清理只
// 影响自己，不会误伤同会话下另一个还在正常续约的 controller（多窗口场景，
// 一个窗口崩了/关了，另一个还开着）。
func TestManualControlOneExpiredControllerDoesNotAffectAnother(t *testing.T) {
	r := &manualControlRegistry{sessions: map[string]map[string]time.Time{}}
	r.start("sess-a", "ctrl-window-a")
	r.start("sess-a", "ctrl-window-b")
	r.sessions["sess-a"]["ctrl-window-a"] = time.Now().Add(-manualControlLeaseTTL - time.Second)
	if !r.active("sess-a") {
		t.Fatal("窗口 B 还在正常续约，会话不该判定为已解除")
	}
	if _, ok := r.sessions["sess-a"]["ctrl-window-a"]; ok {
		t.Error("过期的 controller 应该被清掉")
	}
	if _, ok := r.sessions["sess-a"]["ctrl-window-b"]; !ok {
		t.Error("没过期的 controller 不该被误删")
	}
}

func TestManualControlStartStopDefaultsToInactive(t *testing.T) {
	r := &manualControlRegistry{sessions: map[string]map[string]time.Time{}}
	if r.active("sess-never-started") {
		t.Fatal("从未 start 过的会话不该判定为人工驾驶中")
	}
}

func manualControlRequest(method, path string) *http.Request {
	return httptest.NewRequest(method, path, nil)
}

// resetManualControl 清空全局 manualControl 登记，避免测试之间互相污染。
func resetManualControl(t *testing.T) {
	t.Helper()
	manualControl.mu.Lock()
	manualControl.sessions = map[string]map[string]time.Time{}
	manualControl.mu.Unlock()
	t.Cleanup(func() {
		manualControl.mu.Lock()
		manualControl.sessions = map[string]map[string]time.Time{}
		manualControl.mu.Unlock()
	})
}

func TestManualControlStartHandlerMarksActiveAndStopsRecording(t *testing.T) {
	resetManualControl(t)

	// 顺带验证"接管开始体面收尾录制"：该会话没有进行中的录制时，ManualControlStart
	// 不应该报错或 panic——stopRecordingForSession 内部要正确处理"没有录制"这个
	// 常见路径（大多数接管场景下根本没有录屏在跑）。
	oldRecActive := recActive
	recMu.Lock()
	recActive = map[string]*recorder{}
	recMu.Unlock()
	t.Cleanup(func() {
		recMu.Lock()
		recActive = oldRecActive
		recMu.Unlock()
	})

	rec := httptest.NewRecorder()
	ManualControlStart(rec, manualControlRequest(http.MethodPost, "/manual-control/start?session=sess-a&controller=ctrl-1"))

	if rec.Code != http.StatusOK {
		t.Fatalf("ManualControlStart 应该返回 200，got %d: %s", rec.Code, rec.Body.String())
	}
	if !manualControl.active("sess-a") {
		t.Fatal("ManualControlStart 之后该会话应该判定为人工驾驶中")
	}
}

// TestManualControlStartDoesNotTouchRecording 确认 ManualControlStart 不再
// 碰 recActive/录制状态——早期版本会主动去停当前会话的录制，先后踩过跨
// handler 加锁和响应变慢两类真实 bug（见函数本身的注释），现在完全解耦：
// 就算这个会话当时有一段已经失败/异常的录制挂在 recActive 里，ManualControlStart
// 也不该去碰它、不该在响应里带出任何录制相关字段。录制失败的可见性测试见
// record_test.go 的 TestFinalizeRecordsErrorForRecordingStatus（测 finalize()
// 本身）。
func TestManualControlStartDoesNotTouchRecording(t *testing.T) {
	resetManualControl(t)

	oldRecActive := recActive
	recMu.Lock()
	failing := &recorder{
		session:  "sess-a",
		stop:     make(chan struct{}),
		finished: make(chan struct{}),
		err:      errors.New("模拟 ffmpeg 封盘失败：磁盘已满"),
	}
	failing.stopOnce.Do(func() { close(failing.stop) })
	close(failing.finished)
	recActive = map[string]*recorder{recordSessionKey("sess-a"): failing}
	recMu.Unlock()
	t.Cleanup(func() {
		recMu.Lock()
		recActive = oldRecActive
		recMu.Unlock()
	})

	rec := httptest.NewRecorder()
	ManualControlStart(rec, manualControlRequest(http.MethodPost, "/manual-control/start?session=sess-a&controller=ctrl-1"))

	if rec.Code != http.StatusOK {
		t.Fatalf("接管本身应该照常生效，返回 200，got %d: %s", rec.Code, rec.Body.String())
	}
	if !manualControl.active("sess-a") {
		t.Fatal("接管应该照常生效")
	}
	if strings.Contains(rec.Body.String(), "recording") {
		t.Fatalf("响应不该带任何录制相关字段——ManualControlStart 已经不碰录制了: %s", rec.Body.String())
	}
	recMu.Lock()
	stillThere := recActive[recordSessionKey("sess-a")] == failing
	recMu.Unlock()
	if !stillThere {
		t.Fatal("ManualControlStart 不该动 recActive，这个假录制应该原封不动还在")
	}
}

func TestManualControlStopHandlerClearsActive(t *testing.T) {
	resetManualControl(t)
	manualControl.start("sess-a", "ctrl-1")

	rec := httptest.NewRecorder()
	ManualControlStop(rec, manualControlRequest(http.MethodPost, "/manual-control/stop?session=sess-a&controller=ctrl-1"))

	if rec.Code != http.StatusOK {
		t.Fatalf("ManualControlStop 应该返回 200，got %d: %s", rec.Code, rec.Body.String())
	}
	if manualControl.active("sess-a") {
		t.Fatal("ManualControlStop 之后该会话不该再判定为人工驾驶中")
	}
}

// TestManualControlStopHandlerRequiresMatchingController 确认退出接管只影响
// 发起方自己那一份登记，不会误伤同会话下别的 controller（多窗口场景）。
func TestManualControlStopHandlerRequiresMatchingController(t *testing.T) {
	resetManualControl(t)
	manualControl.start("sess-a", "ctrl-window-a")
	manualControl.start("sess-a", "ctrl-window-b")

	rec := httptest.NewRecorder()
	ManualControlStop(rec, manualControlRequest(http.MethodPost, "/manual-control/stop?session=sess-a&controller=ctrl-window-a"))

	if !manualControl.active("sess-a") {
		t.Fatal("窗口 B 的 controller 还在集合里，会话不该判定为已解除")
	}
}

// TestManualControlStartStaysFast 确认 ManualControlStart 不做任何可能变慢的
// I/O（不再像早期版本那样顺手去停当前会话的录制，见函数本身的注释）——这里
// 只锁一个内存 map，理应稳定地快。录制现在靠自己每秒发现接管、自行收尾（见
// record.go 的 overLimit），跟这个调用完全解耦。
func TestManualControlStartStaysFast(t *testing.T) {
	resetManualControl(t)
	start := time.Now()
	rec := httptest.NewRecorder()
	ManualControlStart(rec, manualControlRequest(http.MethodPost, "/manual-control/start?session=sess-a&controller=ctrl-1"))
	elapsed := time.Since(start)

	if elapsed > 200*time.Millisecond {
		t.Fatalf("ManualControlStart 应该很快返回，实际耗时 %v", elapsed)
	}
	if rec.Code != http.StatusOK {
		t.Fatalf("应该返回 200，got %d: %s", rec.Code, rec.Body.String())
	}
	if !manualControl.active("sess-a") {
		t.Fatal("续约应该立刻生效")
	}
}

// TestManualControlStatusHandler 覆盖 chrome-cli 在还没有具体标签可查时用的路径
// （如 `chrome new` 建标签之前，human_active_on 需要一个已存在的 target_id，用不了）。
func TestManualControlStatusHandler(t *testing.T) {
	resetManualControl(t)

	rec := httptest.NewRecorder()
	ManualControlStatus(rec, manualControlRequest(http.MethodGet, "/manual-control/status?session=sess-a"))
	if rec.Code != http.StatusOK {
		t.Fatalf("ManualControlStatus 应该返回 200，got %d: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"active":false`) {
		t.Fatalf("未接管的会话应该报 active:false，got %s", rec.Body.String())
	}

	manualControl.start("sess-a", "ctrl-1")
	rec = httptest.NewRecorder()
	ManualControlStatus(rec, manualControlRequest(http.MethodGet, "/manual-control/status?session=sess-a"))
	if !strings.Contains(rec.Body.String(), `"active":true`) {
		t.Fatalf("已接管的会话应该报 active:true，got %s", rec.Body.String())
	}
}
