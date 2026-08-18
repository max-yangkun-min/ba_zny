package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// isolateShutdownHandlerState 把 ShutdownHandler 会碰到的全局状态（CDPBase、
// chromePidFile、tabOwners）都重定向到本次测试专属的临时值：ShutdownHandler
// 内部经 otherSessionOwnsTabs()/livePages() 会真的拿 CDPBase 发一次 HTTP 请求、
// Shutdown() 会读 chromePidFile——不隔离的话，开发机/CI worker 上如果真有一个
// 调试用 Chrome 监听着默认的 127.0.0.1:9222，或者 /tmp 下有别的测试/进程留下的
// 同名 pid 文件，这个测试就可能变得不稳定，甚至误碰到真实进程。
//
// CDPBase 指向一个假 CDP（httptest server，/json 直接答一个空列表）而不是干脆
// 指向一个不存在的端口：otherSessionOwnsTabs 现在查询失败时会保守地当成"有
// 别的会话"（fail closed，见该函数注释），指向不存在的端口会让"无冲突场景应该
// 放行"这类用例统统失真，必须让 CDP 查询本身真的成功、返回真的空列表，才能
// 测到"确认没有别的会话"这条路径。
func isolateShutdownHandlerState(t *testing.T) {
	t.Helper()
	oldCDPBase, oldPidFile := CDPBase, chromePidFile
	oldOwners := tabOwners
	mux := http.NewServeMux()
	mux.HandleFunc("/json", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode([]target{})
	})
	fake := httptest.NewServer(mux)
	t.Cleanup(func() {
		fake.Close()
		CDPBase = oldCDPBase
		chromePidFile = oldPidFile
		tabOwners = oldOwners
	})
	CDPBase = fake.URL
	chromePidFile = filepath.Join(t.TempDir(), "chrome.pid")
	tabOwners = &ownerRegistry{owners: map[string]string{}, used: map[string]int64{}}
}

// TestShutdownHandlerRejectsViewersEvenWithConfirm 是这次改动要锁定的核心不变量：
// 镜像面板有观看端时，--confirm 不能绕过——正在看的人不该被没商量地关掉。这个
// 检查排在 otherSessionOwnsTabs/Shutdown() 之前，viewers>0 时函数应该直接
// 407/409 返回，不触碰任何需要真实 Chrome 的逻辑。
func TestShutdownHandlerRejectsViewersEvenWithConfirm(t *testing.T) {
	viewers.Store(1)
	defer viewers.Store(0)

	req := httptest.NewRequest(http.MethodPost, "/shutdown?confirm=1", nil)
	rec := httptest.NewRecorder()

	ShutdownHandler(rec, req)

	if rec.Code != http.StatusConflict {
		t.Fatalf("viewers>0 时即使带 confirm=1 也该被拒绝，got status=%d body=%s", rec.Code, rec.Body.String())
	}
}

// TestShutdownHandlerRejectsTakeoverEvenWithConfirm 覆盖 Codex review 抓到的
// 真实 bug：chrome shutdown 走 main() 里的直接分发，不经过 daemon/execute_verb，
// 压根碰不到会话级接管检查（那道检查只挡了普通动词），而 viewers 只在镜像 WS
// 连上时才 >0——接管刚开始、WS 还没连上或正在断线重连的这几秒窗口里 viewers
// 恰好是 0，光靠 viewers 检查会放过这次 shutdown，把用户正在接管的 Chrome 进程
// 直接杀掉。跟 viewers>0 一样是不留例外的边界，不接受 confirm 绕过。
func TestShutdownHandlerRejectsTakeoverEvenWithConfirm(t *testing.T) {
	resetManualControl(t)
	viewers.Store(0) // 复现"WS 还没连上"这个真实场景：接管中但 viewers 恰好是 0
	manualControl.start("sess-shutdown-takeover", "ctrl-1")

	req := httptest.NewRequest(http.MethodPost, "/shutdown?session=sess-shutdown-takeover&confirm=1", nil)
	rec := httptest.NewRecorder()

	ShutdownHandler(rec, req)

	if rec.Code != http.StatusConflict {
		t.Fatalf("接管中即使带 confirm=1 也该被拒绝，got status=%d body=%s", rec.Code, rec.Body.String())
	}
}

// TestShutdownHandlerRejectsTakeoverFromAnotherSession 覆盖 Codex review 二轮
// 抓到的真实 bug：持久沙盒下同一用户可能同时开着多个并发会话，共用同一个
// browserd/Chrome 进程。这次 shutdown 请求带的 session（B）自己没在接管，
// 但另一个会话（A）正在接管——Chrome 是所有会话共用的唯一资源，不能因为
// "发起请求的这个会话没在接管"就放过，必须查任意会话（manualControl.anyActive，
// 不是按 session 查的 active）。
func TestShutdownHandlerRejectsTakeoverFromAnotherSession(t *testing.T) {
	resetManualControl(t)
	viewers.Store(0)
	manualControl.start("sess-A-takeover", "ctrl-1")

	req := httptest.NewRequest(http.MethodPost, "/shutdown?session=sess-B-unrelated&confirm=1", nil)
	rec := httptest.NewRecorder()

	ShutdownHandler(rec, req)

	if rec.Code != http.StatusConflict {
		t.Fatalf("会话 A 正在接管时，会话 B 发起的 shutdown 也该被拒绝，got status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestShutdownHandlerAllowsWhenNoViewers(t *testing.T) {
	isolateShutdownHandlerState(t)
	viewers.Store(0)

	req := httptest.NewRequest(http.MethodPost, "/shutdown", nil)
	rec := httptest.NewRecorder()

	ShutdownHandler(rec, req)

	// 没有观看端、没有别的会话标签（本测试没有落任何 tabOwners 记录）、没有录制：
	// 应该放行走到 Shutdown()（Chrome 本来就没跑，返回 wasRunning=false，200）。
	if rec.Code != http.StatusOK {
		t.Fatalf("无冲突场景应该放行，got status=%d body=%s", rec.Code, rec.Body.String())
	}
}

// TestShutdownHandlerFailsClosedWhenCDPUnreachable 复现了实测踩到的真实 bug：
// CDP 查询（listPages）失败时，旧实现把它当成"真的没有标签"处理，于是
// otherSessionOwnsTabs 得出"没有别的会话"的结论，无 confirm 也会放行——一次
// 网络抖动/CDP 响应短暂卡住，就能悄悄绕过跨会话保护，把可能还在用的共享
// Chrome 直接关掉。查不清楚时必须保守拒绝，不能当成"确认没有"。
//
// 必须让 chromeMightBeRunning() 判真（落一个匹配端口的孤儿 pid 文件），
// 不然测的是"Chrome 压根没在跑"那条分支（见下面
// TestShutdownHandlerAllowsNoOpWhenChromeNotRunning），两条路径判断不一样，
// 不能共用同一份"没有孤儿 pid 文件"的设置。
func TestShutdownHandlerFailsClosedWhenCDPUnreachable(t *testing.T) {
	viewers.Store(0)
	oldCDPBase, oldPidFile := CDPBase, chromePidFile
	oldOwners := tabOwners
	t.Cleanup(func() {
		CDPBase = oldCDPBase
		chromePidFile = oldPidFile
		tabOwners = oldOwners
	})
	fakeURL := fakeCDPUnreachable(t)
	CDPBase = fakeURL
	chromePidFile = filepath.Join(t.TempDir(), "chrome.pid")
	tabOwners = &ownerRegistry{owners: map[string]string{}, used: map[string]int64{}}

	port, err := strconv.Atoi(fakeURL[strings.LastIndex(fakeURL, ":")+1:])
	if err != nil {
		t.Fatalf("解析假 CDP 端口失败: %v", err)
	}
	proc := spawnFakeChrome(t, port) // 让 chromeMightBeRunning() 判真：Chrome 可能真在跑，只是这次查不清楚
	writeChromePidFile(proc.Pid)

	req := httptest.NewRequest(http.MethodPost, "/shutdown", nil)
	rec := httptest.NewRecorder()

	ShutdownHandler(rec, req)

	if rec.Code != http.StatusConflict {
		t.Fatalf("CDP 查不通时应该保守拒绝（fail closed），got status=%d body=%s", rec.Code, rec.Body.String())
	}
}

// TestShutdownHandlerAllowsNoOpWhenChromeNotRunning 复现了实测踩到的真实 bug：
// Chrome 已经不在跑了（idle 回收后、崩溃后、或 browserd 刚起还没人碰过浏览器），
// /json 同样连不上——如果不区分"Chrome 可能真的在跑、只是查不清楚"和"压根
// 没有 Chrome"，上一条 fail-closed 修复会把一次普通的 `chrome shutdown`（不带
// --confirm）也当成"别的会话在用"拒绝掉，跟它自己承诺的"Chrome 没在跑就是
// 无害空操作（wasRunning=false）"矛盾。
func TestShutdownHandlerAllowsNoOpWhenChromeNotRunning(t *testing.T) {
	viewers.Store(0)
	oldCDPBase, oldPidFile := CDPBase, chromePidFile
	oldOwners := tabOwners
	t.Cleanup(func() {
		CDPBase = oldCDPBase
		chromePidFile = oldPidFile
		tabOwners = oldOwners
	})
	CDPBase = fakeCDPUnreachable(t)                          // Chrome 没在跑，/json 自然连不上
	chromePidFile = filepath.Join(t.TempDir(), "chrome.pid") // 没有孤儿 pid 文件
	tabOwners = &ownerRegistry{owners: map[string]string{}, used: map[string]int64{}}

	req := httptest.NewRequest(http.MethodPost, "/shutdown", nil)
	rec := httptest.NewRecorder()

	ShutdownHandler(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("Chrome 压根没在跑时应该放行成无害空操作，got status=%d body=%s", rec.Code, rec.Body.String())
	}
}

// TestShutdownHandlerSerializesWithTabCreation 复现了实测踩到的真实 TOCTOU
// 竞态：ShutdownHandler 查过一遍 otherSessionOwnsTabs() 确认没有别的会话拥有
// 标签、准备放行，但在这之后、真正调用 Shutdown() 之前，另一个会话的
// NewTab/ClaimTab 请求插了进来——它们跟这次检查不共享锁，创建的标签这次检查
// 根本看不见，一次没带 --confirm 的 shutdown 就会把它也一并干掉。
//
// 不需要真的跑 NewTab（要真实 CDP），直接验证 shutdownGuardMu 本身接线对了：
// 外部先占住这把锁（模拟"NewTab/ClaimTab 正在进行到一半"），并发调用
// ShutdownHandler 应该老老实实等锁，不能绕过去先跑完。
func TestShutdownHandlerSerializesWithTabCreation(t *testing.T) {
	viewers.Store(0)
	shutdownGuardMu.Lock()
	unlocked := make(chan struct{})
	go func() {
		time.Sleep(80 * time.Millisecond)
		close(unlocked)
		shutdownGuardMu.Unlock()
	}()

	oldCDPBase, oldPidFile := CDPBase, chromePidFile
	oldOwners := tabOwners
	t.Cleanup(func() {
		CDPBase = oldCDPBase
		chromePidFile = oldPidFile
		tabOwners = oldOwners
	})
	CDPBase = fakeCDPUnreachable(t)
	chromePidFile = filepath.Join(t.TempDir(), "chrome.pid")
	tabOwners = &ownerRegistry{owners: map[string]string{}, used: map[string]int64{}}

	req := httptest.NewRequest(http.MethodPost, "/shutdown", nil)
	rec := httptest.NewRecorder()

	done := make(chan struct{})
	go func() {
		ShutdownHandler(rec, req)
		close(done)
	}()

	select {
	case <-done:
		t.Fatal("ShutdownHandler 不该在 shutdownGuardMu 被占用期间就跑完——说明它没有真的等这把锁")
	case <-time.After(20 * time.Millisecond):
		// 符合预期：这时候锁还没放，ShutdownHandler 应该还在等。
	}

	<-unlocked
	<-done // 锁一放开，ShutdownHandler 应该能继续跑完
}

// TestTabCreationLeaseSerializesWithShutdown 覆盖 TabCreationLease 自己也持有
// shutdownGuardMu：不然创建租约的登记动作本身可能夹在 ShutdownHandler 已经
// 查过"没有别的会话在建标签"、还没真正调用 Shutdown() 之间落地——那种情况下
// 租约记上了也没用，这次 shutdown 已经决定放行了。用外部先占锁模拟"shutdown
// 检查/执行正在进行"，并发的创建租约请求应该老实等锁。
func TestTabCreationLeaseSerializesWithShutdown(t *testing.T) {
	resetCreationLease(t)
	shutdownGuardMu.Lock()
	unlocked := make(chan struct{})
	go func() {
		time.Sleep(80 * time.Millisecond)
		close(unlocked)
		shutdownGuardMu.Unlock()
	}()

	req := httptest.NewRequest(http.MethodPost, "/tabs/creation-lease?session=sess-A", nil)
	rec := httptest.NewRecorder()

	done := make(chan struct{})
	go func() {
		TabCreationLease(rec, req)
		close(done)
	}()

	select {
	case <-done:
		t.Fatal("TabCreationLease 不该在 shutdownGuardMu 被占用期间就跑完——说明它没有真的等这把锁")
	case <-time.After(20 * time.Millisecond):
		// 符合预期：这时候锁还没放，TabCreationLease 应该还在等。
	}

	<-unlocked
	<-done
	if rec.Code != http.StatusOK {
		t.Fatalf("锁放开后应该正常登记成功，got status=%d body=%s", rec.Code, rec.Body.String())
	}
}

// TestManualControlStartSerializesWithShutdown 覆盖 Codex review 抓到的真实
// 竞态：ShutdownHandler 在 shutdownGuardMu 内复查过一次接管状态、确认没有才
// 真正调用 Shutdown()（走 CDP 优雅关闭，可能有几秒真实网络往返）——如果这次
// start 恰好插在"复查通过"和"Chrome 真正关掉"之间，接管会标记成功，但共享
// Chrome 已经在被摧毁的路上，出现"接管生效了、浏览器却没了"的瞬间不一致。
// 跟 TestTabCreationLeaseSerializesWithShutdown 同一个模式：外部先占住锁模拟
// "shutdown 检查/执行正在进行"，并发的 ManualControlStart 应该老实等锁，不能
// 抢在它前面登记。
func TestManualControlStartSerializesWithShutdown(t *testing.T) {
	resetManualControl(t)
	shutdownGuardMu.Lock()
	unlocked := make(chan struct{})
	go func() {
		time.Sleep(80 * time.Millisecond)
		close(unlocked)
		shutdownGuardMu.Unlock()
	}()

	req := httptest.NewRequest(http.MethodPost, "/manual-control/start?session=sess-A&controller=ctrl-1", nil)
	rec := httptest.NewRecorder()

	done := make(chan struct{})
	go func() {
		ManualControlStart(rec, req)
		close(done)
	}()

	select {
	case <-done:
		t.Fatal("ManualControlStart 不该在 shutdownGuardMu 被占用期间就跑完——说明它没有真的等这把锁")
	case <-time.After(20 * time.Millisecond):
		// 符合预期：这时候锁还没放，ManualControlStart 应该还在等。
	}

	<-unlocked
	<-done
	if rec.Code != http.StatusOK {
		t.Fatalf("锁放开后应该正常登记成功，got status=%d body=%s", rec.Code, rec.Body.String())
	}
	if !manualControl.active("sess-A") {
		t.Fatal("锁放开后应该正常标记会话为接管中")
	}
}
