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

// TestStreamClosesFrontOnCDPDisconnect 回归测试 issue #1274：
// CDP 连接断开（Chrome 崩溃/OOM 重启、活跃标签被外部关闭）时，StreamHandler
// 必须主动关闭面向前端的 WebSocket——否则主循环仍阻塞在 front.ReadMessage 上，
// 前端 ping/pong 照常应答、看起来「已连接」但画面永久冻结，onclose 永远不触发，
// 自动重连也就无从谈起。
//
// 用假 Chrome（httptest：/json/version、/json、/devtools/page/T1 的 WS stub）
// 驱动完整 StreamHandler，掐断 CDP 侧后断言前端连接在限时内收到关闭。
func TestStreamClosesFrontOnCDPDisconnect(t *testing.T) {
	// 隔离全局态：CDPBase 指向假 Chrome；tab 归属注册表落到临时目录，
	// 避免测试 prune 时改写本机真实 browserd 的 /tmp 注册表文件。
	oldBase, oldOwnersFile, oldOwners := CDPBase, ownersFile, tabOwners
	defer func() { CDPBase, ownersFile, tabOwners = oldBase, oldOwnersFile, oldOwners }()
	ownersFile = filepath.Join(t.TempDir(), "owners.json")
	tabOwners = loadOwners()

	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	cdpConns := make(chan *websocket.Conn, 1)

	mux := http.NewServeMux()
	fake := httptest.NewServer(mux)
	defer fake.Close()
	CDPBase = fake.URL
	wsBase := "ws" + strings.TrimPrefix(fake.URL, "http")

	mux.HandleFunc("/json/version", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]string{"User-Agent": "fake-chrome"})
	})
	mux.HandleFunc("/json", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode([]target{{
			ID: "T1", Type: "page", Title: "t", URL: "about:blank",
			WebSocketDebuggerURL: wsBase + "/devtools/page/T1",
		}})
	})
	// 假 CDP 端点：收下 StreamHandler 发来的命令（Page.enable / startScreencast 等）
	// 直到测试主动掐断连接。
	mux.HandleFunc("/devtools/page/T1", func(w http.ResponseWriter, r *http.Request) {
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
