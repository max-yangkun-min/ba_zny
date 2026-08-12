package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// newFakeCDPPage 起一个假 Chrome（httptest：/json/version、/json、/devtools/page/{id}
// 的 WS stub），供 StreamHandler 测试驱动完整的镜像连接。返回 CDP 端连接的 channel，
// 每次有新的 CDP WS 连接建立都会塞进去。
func newFakeCDPPage(t *testing.T, pageID string) chan *websocket.Conn {
	t.Helper()
	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	cdpConns := make(chan *websocket.Conn, 1)

	mux := http.NewServeMux()
	fake := httptest.NewServer(mux)
	t.Cleanup(fake.Close)
	CDPBase = fake.URL
	wsBase := "ws" + strings.TrimPrefix(fake.URL, "http")

	mux.HandleFunc("/json/version", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]string{"User-Agent": "fake-chrome"})
	})
	mux.HandleFunc("/json", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode([]target{{
			ID: pageID, Type: "page", Title: "t", URL: "about:blank",
			WebSocketDebuggerURL: wsBase + "/devtools/page/" + pageID,
		}})
	})
	// 假 CDP 端点：收下 StreamHandler 发来的命令（Page.enable / startScreencast 等）
	// 直到测试主动掐断连接。
	mux.HandleFunc("/devtools/page/"+pageID, func(w http.ResponseWriter, r *http.Request) {
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		cdpConns <- c
		for {
			if _, _, err := c.ReadMessage(); err != nil {
				return
			}
		}
	})
	return cdpConns
}

// TestStreamClosesFrontOnCDPDisconnect 回归测试 issue #1274：
// CDP 连接断开（Chrome 崩溃/OOM 重启、活跃标签被外部关闭）时，StreamHandler
// 必须主动关闭面向前端的 WebSocket——否则主循环仍阻塞在 front.ReadMessage 上，
// 前端 ping/pong 照常应答、看起来「已连接」但画面永久冻结，onclose 永远不触发，
// 自动重连也就无从谈起。
//
// 用假 Chrome 驱动完整 StreamHandler，掐断 CDP 侧后断言前端连接在限时内收到关闭。
func TestStreamClosesFrontOnCDPDisconnect(t *testing.T) {
	// 隔离全局态：CDPBase 指向假 Chrome；tab 归属注册表落到临时目录，
	// 避免测试 prune 时改写本机真实 browserd 的 /tmp 注册表文件。
	oldBase, oldOwnersFile, oldOwners := CDPBase, ownersFile, tabOwners
	defer func() { CDPBase, ownersFile, tabOwners = oldBase, oldOwnersFile, oldOwners }()
	ownersFile = filepath.Join(t.TempDir(), "owners.json")
	tabOwners = loadOwners()

	cdpConns := newFakeCDPPage(t, "T1")

	stream := httptest.NewServer(http.HandlerFunc(StreamHandler))
	defer stream.Close()

	front, _, err := websocket.DefaultDialer.Dial(
		"ws"+strings.TrimPrefix(stream.URL, "http")+"/stream", nil)
	if err != nil {
		t.Fatalf("连接 /stream 失败: %v", err)
	}
	defer front.Close()

	// 等 StreamHandler 完成 CDP 拨号，并收到首条下行消息（level 档位标签）确认桥已建好。
	var cdp *websocket.Conn
	select {
	case cdp = <-cdpConns:
	case <-time.After(5 * time.Second):
		t.Fatal("StreamHandler 未在限时内连上假 CDP")
	}
	_ = front.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, _, err := front.ReadMessage(); err != nil {
		t.Fatalf("未收到首条下行消息: %v", err)
	}

	// 模拟 Chrome 崩溃：掐断 CDP 连接。
	_ = cdp.Close()

	// 断言：前端连接必须在限时内被服务端关闭（ReadMessage 返回错误），
	// 而不是永远只剩 ping/pong 的「假活」。
	deadline := time.Now().Add(5 * time.Second)
	for {
		_ = front.SetReadDeadline(deadline)
		_, _, err := front.ReadMessage()
		if err == nil {
			continue // 关闭前可能还有排队中的下行消息，读掉即可
		}
		if websocket.IsCloseError(err, websocket.CloseGoingAway) {
			return // 服务端按预期发了 close 帧
		}
		// 其它错误：只要不是本地读超时（说明服务端根本没关），也算连接已断开。
		if strings.Contains(err.Error(), "timeout") {
			t.Fatal("CDP 断开后前端 WS 未被服务端关闭（画面冻结假活，issue #1274）")
		}
		return
	}
}

// isolateTabOwnersForTest 清空当前 tabOwners 的内容供测试隔离用，但不重新赋值
// 包变量本身——StreamHandler 收到真实控制消息时会在自己的 goroutine 里调
// touchTab 读 tabOwners，如果测试直接把 tabOwners 换成一个新指针（哪怕测试
// 结束时用 defer 换回去），跟这个仍在跑的 goroutine 之间就是对同一个包变量的
// 无锁并发读写，-race 能抓到（httptest.Server.Close 不保证等 WebSocket 这种
// 被 Hijack 走的连接对应的 handler goroutine 真正退出）。所有变动都经
// tabOwners.mu，和 touchTab 内部的加锁路径天然同步，没有这个问题。
func isolateTabOwnersForTest(t *testing.T) {
	t.Helper()
	tabOwners.mu.Lock()
	oldOwners, oldUsed := tabOwners.owners, tabOwners.used
	tabOwners.owners = map[string]string{}
	tabOwners.used = map[string]int64{}
	tabOwners.mu.Unlock()
	t.Cleanup(func() {
		tabOwners.mu.Lock()
		tabOwners.owners, tabOwners.used = oldOwners, oldUsed
		tabOwners.mu.Unlock()
	})
}

// TestStreamMouseMoveDoesNotMarkHumanActive 复现了实测踩到的真实 bug：鼠标移动
// （不按键，只是划过镜像面板或者停在上面）之前会被当成"人在操作"记一次
// humanActivity，导致 agent 在这个标签上的操作被 require_no_human_control
// 频繁拒绝——用户只要把鼠标放在面板上、哪怕什么都没点，agent 的命令就会接连
// 被挡。鼠标移动只用来画虚拟光标，不代表用户真的在跟页面交互，不该计入。
// 真正的点击（down/up）必须仍然计入，否则会反过来让点击接管失效。
func TestStreamMouseMoveDoesNotMarkHumanActive(t *testing.T) {
	oldBase, oldOwnersFile := CDPBase, ownersFile
	defer func() { CDPBase, ownersFile = oldBase, oldOwnersFile }()
	ownersFile = filepath.Join(t.TempDir(), "owners.json")
	isolateTabOwnersForTest(t)

	humanActivity.mu.Lock()
	humanActivity.lastSeen = map[string]time.Time{}
	humanActivity.mu.Unlock()

	newFakeCDPPage(t, "T1")

	stream := httptest.NewServer(http.HandlerFunc(StreamHandler))
	defer stream.Close()

	front, _, err := websocket.DefaultDialer.Dial(
		"ws"+strings.TrimPrefix(stream.URL, "http")+"/stream?control=1&target=T1", nil)
	if err != nil {
		t.Fatalf("连接 /stream 失败: %v", err)
	}
	defer front.Close()

	_ = front.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, _, err := front.ReadMessage(); err != nil {
		t.Fatalf("未收到首条下行消息: %v", err)
	}

	send := func(v map[string]any) {
		if err := front.WriteJSON(v); err != nil {
			t.Fatalf("写入控制消息失败: %v", err)
		}
	}
	waitUntil := func(want bool, msg string) {
		t.Helper()
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			if humanActivity.active("T1") == want {
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatal(msg)
	}

	send(map[string]any{"type": "mouse", "sub": "move", "x": 1, "y": 1})
	time.Sleep(200 * time.Millisecond) // 给 server 端一点处理时间，确认真的没有被标记
	if humanActivity.active("T1") {
		t.Fatal("鼠标移动（不按键）不该被当成人工活跃")
	}

	send(map[string]any{"type": "mouse", "sub": "down", "x": 1, "y": 1, "button": "left"})
	waitUntil(true, "真正的点击（mousedown）应该被标记为人工活跃")
}

// TestStreamManualClickRefreshesTabUsage 复现了 Codex review 抓到的真实 bug：
// 镜像面板连接期间 markWatched 让 isWatched(id) 一直豁免冻结，但那只是"正在看
// 不冻"，不代表 tabOwners.used（冻结节流吃的时间戳）跟着刷新。手动模式下人
// 真的点了/敲了这个标签，是最正经的一次"用过"信号，如果不刷新 tabOwners.used，
// 用户操作完随手关掉面板（unmarkWatched 一发，isWatched 豁免立刻失效），下一轮
// 扫描会拿一个"面板刚连上时"那么老的旧时间戳去算，可能直接把刚用过的标签冻结掉。
func TestStreamManualClickRefreshesTabUsage(t *testing.T) {
	oldBase, oldOwnersFile := CDPBase, ownersFile
	defer func() { CDPBase, ownersFile = oldBase, oldOwnersFile }()
	ownersFile = filepath.Join(t.TempDir(), "owners.json")
	isolateTabOwnersForTest(t)

	newFakeCDPPage(t, "T1")

	stream := httptest.NewServer(http.HandlerFunc(StreamHandler))
	defer stream.Close()

	front, _, err := websocket.DefaultDialer.Dial(
		"ws"+strings.TrimPrefix(stream.URL, "http")+"/stream?control=1&target=T1", nil)
	if err != nil {
		t.Fatalf("连接 /stream 失败: %v", err)
	}
	defer front.Close()

	_ = front.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, _, err := front.ReadMessage(); err != nil {
		t.Fatalf("未收到首条下行消息: %v", err)
	}

	// 连接本身已经 touchTab 过一次（见 StreamHandler 里的注释），要验证的是"之后
	// 真实的点击会不会再刷新一次"，不能拿连接前的旧时间戳当基线——那样就算完全
	// 不管点击、单靠连接时那一次 touch 也会让断言碰巧通过，测不出这次要修的东西。
	// 用连接建立后、发送点击前的时间戳当基线，中间睡一小会儿制造毫秒级时间差
	// （UnixMilli 精度），点击之后的时间戳必须严格晚于它。
	time.Sleep(5 * time.Millisecond)
	afterConnect := time.Now().UnixMilli()
	time.Sleep(5 * time.Millisecond)

	if err := front.WriteJSON(map[string]any{"type": "mouse", "sub": "down", "x": 1, "y": 1, "button": "left"}); err != nil {
		t.Fatalf("写入控制消息失败: %v", err)
	}

	deadline := time.Now().Add(2 * time.Second)
	for {
		if tabOwners.lastUsed("T1") > afterConnect {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("手动模式下真实点击应该再次刷新 tabOwners.used，否则面板一关就可能被立刻冻结")
		}
		time.Sleep(20 * time.Millisecond)
	}
}
