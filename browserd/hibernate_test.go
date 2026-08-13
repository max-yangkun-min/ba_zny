package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func resetHibernateState(t *testing.T) {
	t.Helper()
	old := hibernateIdleTimeout
	hibernateIdleTimeout = 2 * time.Minute
	oldFile := frozenTabsFile
	frozenTabsFile = filepath.Join(t.TempDir(), "frozen-tabs.json") // 别写真实的 /tmp 落盘路径
	t.Cleanup(func() {
		hibernateIdleTimeout = old
		frozenTabsFile = oldFile
	})

	watchedMu.Lock()
	watchedTargets = map[string]int{}
	watchedMu.Unlock()
	frozenMu.Lock()
	frozenTabs = map[string]bool{}
	frozenMu.Unlock()
	busyMu.Lock()
	busyUntilMs = map[string]int64{}
	busyMu.Unlock()
}

func TestShouldHibernateIgnoresUnownedTabs(t *testing.T) {
	resetHibernateState(t)
	now := time.Now()
	stale := now.Add(-3 * time.Minute).UnixMilli()
	if shouldHibernate("", "tab-home", stale, now, false) {
		t.Fatal("无主标签（如导航主页）不该被冻结")
	}
}

func TestShouldHibernateIgnoresNeverUsedTabs(t *testing.T) {
	resetHibernateState(t)
	if shouldHibernate("sess-1", "tab-a", 0, time.Now(), false) {
		t.Fatal("lastUsed==0（从没被真实用过，比如刚 claim）不该被冻结")
	}
}

func TestShouldHibernateIgnoresActiveRecording(t *testing.T) {
	resetHibernateState(t)
	now := time.Now()
	stale := now.Add(-3 * time.Minute).UnixMilli()
	if shouldHibernate("sess-1", "tab-a", stale, now, true) {
		t.Fatal("正在录制时不该冻结任何标签，录的就是前台标签")
	}
}

func TestShouldHibernateIgnoresWatchedTab(t *testing.T) {
	resetHibernateState(t)
	markWatched("tab-a")
	defer unmarkWatched("tab-a")
	now := time.Now()
	stale := now.Add(-3 * time.Minute).UnixMilli()
	if shouldHibernate("sess-1", "tab-a", stale, now, false) {
		t.Fatal("正被镜像面板观看的标签不该被冻结，冻结了画面会卡住")
	}
}

func TestShouldHibernateFreezesAfterTimeout(t *testing.T) {
	resetHibernateState(t)
	now := time.Now()
	stale := now.Add(-3 * time.Minute).UnixMilli()
	if !shouldHibernate("sess-1", "tab-a", stale, now, false) {
		t.Fatal("超过 2 分钟无活动、没有豁免条件时应该冻结")
	}
}

func TestShouldHibernateKeepsRecentlyUsedTab(t *testing.T) {
	resetHibernateState(t)
	now := time.Now()
	recent := now.Add(-30 * time.Second).UnixMilli()
	if shouldHibernate("sess-1", "tab-a", recent, now, false) {
		t.Fatal("30 秒前刚用过，还没到 2 分钟超时，不该被冻结")
	}
}

// TestMarkWatchedRefCounts 覆盖引用计数语义：理论上可能有多个观看连接指向
// 同一个 target（比如面板重连的瞬间新旧连接短暂重叠），要等最后一个也走了
// 才真正取消"正被观看"状态，不能一个连接断开就误判成没人看了。
func TestMarkWatchedRefCounts(t *testing.T) {
	resetHibernateState(t)
	markWatched("tab-a")
	markWatched("tab-a")
	if !isWatched("tab-a") {
		t.Fatal("标记过应该是 watched 状态")
	}
	unmarkWatched("tab-a")
	if !isWatched("tab-a") {
		t.Fatal("还有一个引用计数没释放，应该仍是 watched 状态")
	}
	unmarkWatched("tab-a")
	if isWatched("tab-a") {
		t.Fatal("引用计数清零后应该不再是 watched 状态")
	}
}

func TestUnmarkWatchedNeverGoesNegative(t *testing.T) {
	resetHibernateState(t)
	unmarkWatched("tab-a") // 没有对应的 markWatched，不该 panic 或产生负计数
	if isWatched("tab-a") {
		t.Fatal("从没标记过，不该是 watched 状态")
	}
}

// TestShouldHibernateIgnoresBusyTab 覆盖 P2 review 指出的场景：`chrome wait
// --timeout 180000 --for-text ...` 这类长阻塞等待不落地 activate_page，不会
// 刷新 tabOwners.used；如果只吃 used 的 2 分钟阈值，等待期间标签会被冻结，
// Page.setWebLifecycleState('frozen') 暂停的 JS/定时器可能正是页面推进这个
// 等待条件用的，冻结了可能永远等不到、白白超时。busy 租约期间即使 lastUsed
// 早已过期也不该冻结。
func TestShouldHibernateIgnoresBusyTab(t *testing.T) {
	resetHibernateState(t)
	now := time.Now()
	stale := now.Add(-3 * time.Minute).UnixMilli()
	markBusyUntil("tab-a", now.Add(1*time.Minute).UnixMilli())
	if shouldHibernate("sess-1", "tab-a", stale, now, false) {
		t.Fatal("busy 租约还没到期时不该冻结，即使 lastUsed 早就超过闲置阈值")
	}
}

func TestIsBusyExpiresAfterLease(t *testing.T) {
	resetHibernateState(t)
	now := time.Now()
	markBusyUntil("tab-a", now.Add(1*time.Minute).UnixMilli())
	if !isBusy("tab-a", now) {
		t.Fatal("租约还没到期，应该判定为 busy")
	}
	later := now.Add(2 * time.Minute)
	if isBusy("tab-a", later) {
		t.Fatal("租约已经到期，不该再判定为 busy")
	}
}

func TestIsBusyFalseWhenNeverMarked(t *testing.T) {
	resetHibernateState(t)
	if isBusy("tab-never-marked", time.Now()) {
		t.Fatal("从没标记过 busy 的标签不该判定为 busy")
	}
}

// TestFrozenTabsPersistAcrossRestart 覆盖 P2 review 指出的场景：browserd 自己
// 被重启（self-heal/手动重启）不代表它管的 Chrome 也重启了，Chrome 常常是孤儿
// 继续存活，之前冻结过的标签在 Chrome 那边仍然是 frozen 状态。冻结记账落盘后，
// 重启（模拟为重新 loadFrozenTabs）读回来应该还是准的，touchTab 才能正确判断
// 要不要发唤醒命令。
func TestFrozenTabsPersistAcrossRestart(t *testing.T) {
	resetHibernateState(t)
	setFrozen("tab-a", true)

	// 模拟 browserd 重启：重新从盘上加载，而不是复用内存里的 frozenTabs。
	reloaded := loadFrozenTabs()
	if !reloaded["tab-a"] {
		t.Fatal("重启后应该还记得 tab-a 是冻结状态")
	}
}

func TestSetFrozenDeletesUnfrozenEntry(t *testing.T) {
	resetHibernateState(t)
	setFrozen("tab-a", true)
	setFrozen("tab-a", false)

	reloaded := loadFrozenTabs()
	if reloaded["tab-a"] {
		t.Fatal("取消冻结后，落盘内容里不该再有这个标签")
	}
}

// TestHibernateTickPreservesStateWhenCDPUnreachable 复现了实测踩到的真实 bug：
// CDP 查询（/json）失败时，旧实现把它当成"标签全没了"，把 frozenTabs/
// busyUntilMs 里现有的记账当场清空——Chrome 可能只是这次查询没答上来，那些
// 标签实际还在，可能还真是 frozen 状态；一清空，isFrozen 就会误判成"没冻结"，
// /touch 该发的唤醒命令就被跳过；长 chrome wait 挂着的 busy 租约也会被误清，
// 等不到超时保护就被中途冻结。查不清楚这一轮该原样跳过，不清理任何记账。
func TestHibernateTickPreservesStateWhenCDPUnreachable(t *testing.T) {
	resetHibernateState(t)
	oldCDPBase := CDPBase
	t.Cleanup(func() { CDPBase = oldCDPBase })
	CDPBase = fakeCDPUnreachable(t)

	setFrozen("tab-a", true)
	markBusyUntil("tab-b", time.Now().Add(1*time.Minute).UnixMilli())

	hibernateTick(time.Now())

	if !isFrozen("tab-a") {
		t.Fatal("CDP 查询失败的这一轮不该清空现有的冻结记账")
	}
	if !isBusy("tab-b", time.Now()) {
		t.Fatal("CDP 查询失败的这一轮不该清掉现有的 busy 租约")
	}
}

// TestHibernateTickRewakesTabTouchedDuringFreezeCall 复现了实测踩到的真实
// 竞态：freezeTab 内部要发一次真实 CDP 往返，这期间标签完全可能刚好被摸了
// （智能体发来一条操作、或镜像面板刚好建连）——touch 那一刻 isFrozen 还是
// false（这次冻结还没落地），不会触发唤醒；等冻结的 CDP 调用真正生效，会把
// 这次"刚被用过"的意图悄悄盖掉，标签就这么卡在冻结态直到下次被摸。用一个假
// CDP：收到 Page.setWebLifecycleState(frozen) 时先模拟一次并发 touch 再回包，
// 断言 hibernateTick 结束后标签已经被纠正唤醒，不是卡在冻结态。
func TestHibernateTickRewakesTabTouchedDuringFreezeCall(t *testing.T) {
	resetHibernateState(t)
	oldBase, oldOwnersFile, oldOwners := CDPBase, ownersFile, tabOwners
	t.Cleanup(func() { CDPBase, ownersFile, tabOwners = oldBase, oldOwnersFile, oldOwners })
	ownersFile = filepath.Join(t.TempDir(), "owners.json")
	tabOwners = loadOwners()
	tabOwners.claim("T1", "sess-1")

	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	mux := http.NewServeMux()
	fake := httptest.NewServer(mux)
	defer fake.Close()
	CDPBase = fake.URL
	wsBase := "ws" + strings.TrimPrefix(fake.URL, "http")

	mux.HandleFunc("/json", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode([]target{{
			ID: "T1", Type: "page", Title: "t", URL: "about:blank",
			WebSocketDebuggerURL: wsBase + "/devtools/page/T1",
		}})
	})
	mux.HandleFunc("/devtools/page/T1", func(w http.ResponseWriter, r *http.Request) {
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		for {
			var msg struct {
				ID     int            `json:"id"`
				Method string         `json:"method"`
				Params map[string]any `json:"params"`
			}
			if err := c.ReadJSON(&msg); err != nil {
				return
			}
			if msg.Method == "Page.setWebLifecycleState" && msg.Params["state"] == "frozen" {
				// 模拟并发：freezeTab 的请求已经发出、还没收到回包这个窗口期，
				// 智能体的下一条操作先一步 touch 了这个标签。
				tabOwners.touch("T1")
			}
			_ = c.WriteJSON(map[string]any{"id": msg.ID, "result": map[string]any{}})
		}
	})

	// 标签闲置已久，第一次核对本该冻结。
	stale := time.Now().Add(-3 * time.Minute).UnixMilli()
	tabOwners.mu.Lock()
	tabOwners.used["T1"] = stale
	tabOwners.mu.Unlock()

	hibernateTick(time.Now())

	if isFrozen("T1") {
		t.Fatal("冻结落地前这个标签被并发 touch 了，最终应该被纠正唤醒，不该停在冻结态")
	}
}

// TestHibernateTickIgnoresOwnTrackedCDPConnections 复现了实测踩到的真实 bug：
// cdpClientCount() 数的是 CDP 端口上全部已建立 TCP 连接，browserd 自己的连接
// （镜像面板的 StreamHandler、录屏、withTab 的临时连接）也会被算进去。如果不
// 减掉这部分，只要镜像面板开着（就是最正常的使用场景），hibernateTick 就会
// 把整轮跳过，冻结节流形同虚设。用两条真实 WS 连接验证：只有 browserd 自己
// 账上的连接时正常冻结；多出一条没被 trackCDPConn 记账的连接（模拟外部
// CDP 客户端）时才跳过。
func TestHibernateTickIgnoresOwnTrackedCDPConnections(t *testing.T) {
	resetHibernateState(t)
	oldBase, oldOwnersFile, oldOwners := CDPBase, ownersFile, tabOwners
	t.Cleanup(func() { CDPBase, ownersFile, tabOwners = oldBase, oldOwnersFile, oldOwners })
	ownersFile = filepath.Join(t.TempDir(), "owners.json")
	tabOwners = loadOwners()
	tabOwners.claim("T1", "sess-1")

	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	mux := http.NewServeMux()
	fake := httptest.NewServer(mux)
	defer fake.Close()
	CDPBase = fake.URL
	wsBase := "ws" + strings.TrimPrefix(fake.URL, "http")

	mux.HandleFunc("/json", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode([]target{{
			ID: "T1", Type: "page", Title: "t", URL: "about:blank",
			WebSocketDebuggerURL: wsBase + "/devtools/page/T1",
		}})
	})
	mux.HandleFunc("/devtools/page/T1", func(w http.ResponseWriter, r *http.Request) {
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		for {
			var msg struct {
				ID int `json:"id"`
			}
			if err := c.ReadJSON(&msg); err != nil {
				return
			}
			_ = c.WriteJSON(map[string]any{"id": msg.ID, "result": map[string]any{}})
		}
	})
	mux.HandleFunc("/held", func(w http.ResponseWriter, r *http.Request) {
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		for {
			if _, _, err := c.ReadMessage(); err != nil {
				return
			}
		}
	})

	stale := time.Now().Add(-3 * time.Minute).UnixMilli()

	// 场景 1：只有 browserd 自己账上的连接（trackCDPConn 记过账）——不该跳过。
	held, _, err := websocket.DefaultDialer.Dial(wsBase+"/held", nil)
	if err != nil {
		t.Fatal(err)
	}
	release := trackCDPConn()
	tabOwners.mu.Lock()
	tabOwners.used["T1"] = stale
	tabOwners.mu.Unlock()

	hibernateTick(time.Now())

	if !isFrozen("T1") {
		t.Fatal("只有 browserd 自己账上的连接时，不该被误判成有外部客户端在用，闲置标签该正常冻结")
	}
	release()
	held.Close()

	// 场景 2：多一条没被记账的连接（模拟外部 CDP 客户端）——该整轮跳过。
	setFrozen("T1", false)
	extra, _, err := websocket.DefaultDialer.Dial(wsBase+"/held", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer extra.Close()
	tabOwners.mu.Lock()
	tabOwners.used["T1"] = stale
	tabOwners.mu.Unlock()

	hibernateTick(time.Now())

	if isFrozen("T1") {
		t.Fatal("多出一条没被记账的连接（模拟外部 CDP 客户端）时，这一轮该整体跳过，不该冻结")
	}

	// 场景 3：那条没被记账的连接实际是 chrome-cli daemon（正在挂着心跳连接）——
	// 不该因为它就整轮跳过，闲置标签该正常冻结。复现了 Codex review 抓到的真实
	// bug：chrome-cli daemon 复用同一条 Playwright CDP 连接跨命令存活，之前没有
	// 心跳机制的话，只要这条连接还开着（哪怕已经空闲很久），hibernateTick 就会
	// 把它误判成账不上的外部客户端，2 分钟闲置冻结在正常 agent 使用场景下形同
	// 虚设。
	daemonHeartbeats.Add(1)
	t.Cleanup(func() { daemonHeartbeats.Add(-1) })

	hibernateTick(time.Now())

	if !isFrozen("T1") {
		t.Fatal("多出的那条连接对应一条活着的 CDP 客户端心跳（模拟 chrome-cli daemon），不该被当成账不上的外部客户端，闲置标签该正常冻结")
	}
}

func TestSetFrozenAndIsFrozen(t *testing.T) {
	resetHibernateState(t)
	if isFrozen("tab-a") {
		t.Fatal("初始状态不该是冻结的")
	}
	setFrozen("tab-a", true)
	if !isFrozen("tab-a") {
		t.Fatal("设置后应该是冻结状态")
	}
	setFrozen("tab-a", false)
	if isFrozen("tab-a") {
		t.Fatal("取消后不该再是冻结状态")
	}
}

// TestCDPClientHeartbeatTracksConnectionLifetime 验证心跳机制替代旧的基于
// TTL 猜测的租约机制之后的核心行为：连接建立时计数加一、连接（不管是客户端
// 主动断开、还是模拟进程被杀导致的连接中断）消失时计数立刻回落，不依赖任何
// 时间猜测。这是 PR #1703 review 来回 5 轮之后从"缩小猜错窗口"改成"消灭猜"
// 的结构性修复——见 CDPClientHeartbeat 的注释。
func TestCDPClientHeartbeatTracksConnectionLifetime(t *testing.T) {
	daemonHeartbeats.Store(0)
	t.Cleanup(func() { daemonHeartbeats.Store(0) })

	mux := http.NewServeMux()
	mux.HandleFunc("/cdp-clients/heartbeat", CDPClientHeartbeat)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	ctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, http.MethodGet,
		srv.URL+"/cdp-clients/heartbeat?session=sess-hb", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()

	if n := daemonHeartbeats.Load(); n != 1 {
		t.Fatalf("心跳连接建立后应该计数为 1，got=%d", n)
	}

	// 模拟 daemon 断开（不管是正常退出、还是被 os._exit(1)/OOM 硬杀，效果都是
	// 底层连接被操作系统关掉）：取消客户端 context，让底层连接断开。
	cancel()
	deadline := time.Now().Add(2 * time.Second)
	for daemonHeartbeats.Load() != 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if n := daemonHeartbeats.Load(); n != 0 {
		t.Fatalf("连接断开后计数应该立刻回落到 0，不需要等任何 TTL，got=%d", n)
	}
}

// TestCDPClientHeartbeatRequiresSession 覆盖参数校验：没有 session 就没法把
// 这条心跳归到哪个 daemon 名下，应该直接拒绝，不建立长连接、不计数。
func TestCDPClientHeartbeatRequiresSession(t *testing.T) {
	daemonHeartbeats.Store(0)
	t.Cleanup(func() { daemonHeartbeats.Store(0) })

	req := httptest.NewRequest(http.MethodGet, "/cdp-clients/heartbeat", nil)
	w := httptest.NewRecorder()
	CDPClientHeartbeat(w, req)

	if w.Code != http.StatusBadRequest {
		t.Fatalf("缺少 session 参数应该拒绝，got status=%d", w.Code)
	}
	if n := daemonHeartbeats.Load(); n != 0 {
		t.Fatalf("被拒绝的请求不该计数，got=%d", n)
	}
}
