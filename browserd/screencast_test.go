package main

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

type fakeCDPPage struct {
	connections  chan *websocket.Conn
	activations  chan string
	disconnected chan struct{}
	methods      chan string
}

func newFakeCDPPage(t *testing.T, pageID string) *fakeCDPPage {
	t.Helper()
	return newFakeCDPPageWithRequests(t, pageID, nil)
}

func newFakeCDPPageWithRequests(t *testing.T, pageID string, onRequest func(*websocket.Conn, string)) *fakeCDPPage {
	t.Helper()
	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	page := &fakeCDPPage{
		connections:  make(chan *websocket.Conn, 2),
		activations:  make(chan string, 2),
		disconnected: make(chan struct{}, 2),
		methods:      make(chan string, 32),
	}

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
	mux.HandleFunc("/json/activate/"+pageID, func(w http.ResponseWriter, _ *http.Request) {
		page.activations <- pageID
		w.WriteHeader(http.StatusOK)
	})
	mux.HandleFunc("/devtools/page/"+pageID, func(w http.ResponseWriter, r *http.Request) {
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		page.connections <- c
		for {
			_, data, err := c.ReadMessage()
			if err != nil {
				page.disconnected <- struct{}{}
				return
			}
			var request struct {
				ID     int    `json:"id"`
				Method string `json:"method"`
			}
			if json.Unmarshal(data, &request) != nil {
				continue
			}
			if request.Method != "" {
				page.methods <- request.Method
			}
			if request.ID != 0 {
				_ = c.WriteJSON(map[string]any{"id": request.ID, "result": map[string]any{}})
			}
			if onRequest != nil {
				onRequest(c, request.Method)
			}
		}
	})
	return page
}

// TestStreamClosesFrontOnCDPDisconnect 回归测试 issue #1274：
// CDP 连接断开（Chrome 崩溃/OOM 重启、活跃标签被外部关闭）时，StreamHandler
// 必须主动关闭面向前端的 WebSocket——否则主循环仍阻塞在 front.ReadMessage 上，
// 前端 ping/pong 照常应答、看起来「已连接」但画面永久冻结，onclose 永远不触发，
// 自动重连也就无从谈起。
//
// 用假 Chrome 驱动完整 StreamHandler，掐断 CDP 侧后断言前端连接在限时内收到关闭。
func TestStreamClosesFrontOnCDPDisconnect(t *testing.T) {
	oldBase, oldOwnersFile, oldOwners := CDPBase, ownersFile, tabOwners
	defer func() { CDPBase, ownersFile, tabOwners = oldBase, oldOwnersFile, oldOwners }()
	ownersFile = filepath.Join(t.TempDir(), "owners.json")
	tabOwners = loadOwners()

	page := newFakeCDPPage(t, "T1")

	stream := httptest.NewServer(http.HandlerFunc(StreamHandler))
	defer stream.Close()

	front, _, err := websocket.DefaultDialer.Dial(
		"ws"+strings.TrimPrefix(stream.URL, "http")+"/stream", nil)
	if err != nil {
		t.Fatalf("连接 /stream 失败: %v", err)
	}
	defer front.Close()

	var cdp *websocket.Conn
	select {
	case cdp = <-page.connections:
	case <-time.After(5 * time.Second):
		t.Fatal("StreamHandler 未在限时内连上假 CDP")
	}
	_ = front.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, _, err := front.ReadMessage(); err != nil {
		t.Fatalf("未收到首条下行消息: %v", err)
	}

	_ = cdp.Close()

	deadline := time.Now().Add(5 * time.Second)
	for {
		_ = front.SetReadDeadline(deadline)
		_, _, err := front.ReadMessage()
		if err == nil {
			continue
		}
		if websocket.IsCloseError(err, websocket.CloseGoingAway) {
			return
		}
		if strings.Contains(err.Error(), "timeout") {
			t.Fatal("CDP 断开后前端 WS 未被服务端关闭（画面冻结假活，issue #1274）")
		}
		return
	}
}

// 后台标签仅从 frozen 切回 lifecycle active 仍可能保持 hidden，不产 screencast
// 帧。StreamHandler 必须在连接 page CDP 之前先把选定目标真正前置。
func TestStreamActivatesTargetBeforeScreencast(t *testing.T) {
	oldBase, oldOwnersFile := CDPBase, ownersFile
	defer func() { CDPBase, ownersFile = oldBase, oldOwnersFile }()
	ownersFile = filepath.Join(t.TempDir(), "owners.json")
	isolateTabOwnersForTest(t)

	page := newFakeCDPPage(t, "T1")
	tabOwners.claim("T1", "S1")
	stream := httptest.NewServer(http.HandlerFunc(StreamHandler))
	defer stream.Close()

	front, _, err := websocket.DefaultDialer.Dial(
		"ws"+strings.TrimPrefix(stream.URL, "http")+"/stream?session=S1&target=T1", nil)
	if err != nil {
		t.Fatalf("连接 /stream 失败: %v", err)
	}
	defer front.Close()

	select {
	case got := <-page.activations:
		if got != "T1" {
			t.Fatalf("激活了错误标签: got=%q want=T1", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("StreamHandler 开始 screencast 前没有激活目标标签")
	}
	select {
	case <-page.connections:
	case <-time.After(2 * time.Second):
		t.Fatal("激活目标后没有连接 page CDP")
	}
	_ = front.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := front.ReadMessage(); err != nil {
		t.Fatalf("镜像初始化未完成: %v", err)
	}
	// HTTP activation alone leaves headless-shell pages hidden (#3882).
	visible := false
initializing:
	for {
		select {
		case method := <-page.methods:
			if method == "Emulation.setFocusEmulationEnabled" {
				visible = true
			}
			if method == "Page.startScreencast" {
				if !visible {
					t.Fatal("镜像启动前没有恢复 headless 页面的可见性")
				}
				break initializing
			}
		case <-time.After(2 * time.Second):
			t.Fatal("镜像没有启动 screencast")
		}
	}
	_ = front.Close()
	select {
	case <-page.disconnected:
	case <-time.After(2 * time.Second):
		t.Fatal("关闭前端连接后 StreamHandler 没有释放 page CDP")
	}
}

func TestStreamDoesNotStealFrontTabDuringRecording(t *testing.T) {
	oldBase, oldOwnersFile := CDPBase, ownersFile
	defer func() { CDPBase, ownersFile = oldBase, oldOwnersFile }()
	ownersFile = filepath.Join(t.TempDir(), "owners.json")
	isolateTabOwnersForTest(t)

	recorder := &recorder{session: "S2", capturing: true}
	recMu.Lock()
	recActive[recordSessionKey(recorder.session)] = recorder
	recMu.Unlock()
	t.Cleanup(func() {
		recMu.Lock()
		delete(recActive, recordSessionKey(recorder.session))
		recMu.Unlock()
	})

	page := newFakeCDPPage(t, "T1")
	tabOwners.claim("T1", "S1")
	markFront("recording-tab")
	stream := httptest.NewServer(http.HandlerFunc(StreamHandler))
	defer stream.Close()

	front, _, err := websocket.DefaultDialer.Dial(
		"ws"+strings.TrimPrefix(stream.URL, "http")+"/stream?session=S1&target=T1", nil)
	if err != nil {
		t.Fatalf("连接 /stream 失败: %v", err)
	}
	defer front.Close()

	_ = front.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, data, err := front.ReadMessage()
	if err != nil {
		t.Fatalf("录屏占用前台时没有返回可重试错误: %v", err)
	}
	var msg map[string]any
	if json.Unmarshal(data, &msg) != nil || msg["code"] != "recording_front_busy" {
		t.Fatalf("录屏占用前台时错误不正确: %s", data)
	}
	select {
	case got := <-page.activations:
		t.Fatalf("录屏期间不应前置被动镜像标签，意外激活 %q", got)
	default:
	}
	select {
	case <-page.connections:
		t.Fatal("录屏占用前台时不应启动注定无首帧的 screencast")
	default:
	}
}

func TestStreamClaimsAndNavigatesStartupPage(t *testing.T) {
	oldBase, oldOwnersFile := CDPBase, ownersFile
	defer func() { CDPBase, ownersFile = oldBase, oldOwnersFile }()
	ownersFile = filepath.Join(t.TempDir(), "owners.json")
	isolateTabOwnersForTest(t)
	setStartupPage("T1")
	t.Cleanup(func() { setStartupPage("") })

	page := newFakeCDPPage(t, "T1")
	stream := httptest.NewServer(http.HandlerFunc(StreamHandler))
	defer stream.Close()

	front, _, err := websocket.DefaultDialer.Dial(
		"ws"+strings.TrimPrefix(stream.URL, "http")+"/stream?session=S1", nil)
	if err != nil {
		t.Fatalf("连接 /stream 失败: %v", err)
	}
	defer front.Close()

	deadline := time.After(2 * time.Second)
	for {
		select {
		case method := <-page.methods:
			if method == "Page.navigate" {
				goto navigated
			}
		case <-deadline:
			t.Fatal("首次使用没有把 Chrome 启动占位页导航到 Blade 主页")
		}
	}

navigated:
	claimDeadline := time.Now().Add(2 * time.Second)
	for tabOwners.ownerOf("T1") != "S1" {
		if time.Now().After(claimDeadline) {
			t.Fatalf("启动占位页没有归属首次使用的 session: got=%q want=S1", tabOwners.ownerOf("T1"))
		}
		time.Sleep(10 * time.Millisecond)
	}
	select {
	case got := <-page.activations:
		if got != "T1" {
			t.Fatalf("激活了错误标签: got=%q want=T1", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("认领启动占位页后没有将它前置")
	}
	_ = front.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := front.ReadMessage(); err != nil {
		t.Fatalf("镜像初始化未完成: %v", err)
	}
	_ = front.Close()
	for i := 0; i < 2; i++ {
		select {
		case <-page.disconnected:
		case <-time.After(2 * time.Second):
			t.Fatal("关闭前端连接后 StreamHandler 没有释放全部 page CDP")
		}
	}
}

func TestStandaloneStreamNavigatesStartupPageWithoutClaimingIt(t *testing.T) {
	oldBase, oldOwnersFile := CDPBase, ownersFile
	defer func() { CDPBase, ownersFile = oldBase, oldOwnersFile }()
	ownersFile = filepath.Join(t.TempDir(), "owners.json")
	isolateTabOwnersForTest(t)
	setStartupPage("T1")
	t.Cleanup(func() { setStartupPage("") })

	page := newFakeCDPPage(t, "T1")
	stream := httptest.NewServer(http.HandlerFunc(StreamHandler))
	defer stream.Close()

	front, _, err := websocket.DefaultDialer.Dial(
		"ws"+strings.TrimPrefix(stream.URL, "http")+"/stream", nil)
	if err != nil {
		t.Fatalf("连接独立 /stream 失败: %v", err)
	}
	defer front.Close()

	deadline := time.After(2 * time.Second)
	for {
		select {
		case method := <-page.methods:
			if method == "Page.navigate" {
				goto navigated
			}
		case <-deadline:
			t.Fatal("独立 viewer 没有把 Chrome 启动占位页导航到 Blade 主页")
		}
	}

navigated:
	if owner := tabOwners.ownerOf("T1"); owner != "" {
		t.Fatalf("独立 viewer 不应登记会话归属: got=%q", owner)
	}
	for i := 0; i < 2; i++ {
		select {
		case <-page.connections:
		case <-time.After(2 * time.Second):
			t.Fatal("独立 viewer 没有建立完整的 CDP 连接")
		}
	}
	_ = front.Close()
	for i := 0; i < 2; i++ {
		select {
		case <-page.disconnected:
		case <-time.After(2 * time.Second):
			t.Fatal("关闭独立 viewer 后 StreamHandler 没有释放全部 page CDP")
		}
	}
}

func TestStreamClosesWhenFirstFrameTimesOut(t *testing.T) {
	oldBase, oldOwnersFile, oldTimeout := CDPBase, ownersFile, screencastFirstFrameTimeout
	defer func() {
		CDPBase, ownersFile, screencastFirstFrameTimeout = oldBase, oldOwnersFile, oldTimeout
	}()
	ownersFile = filepath.Join(t.TempDir(), "owners.json")
	screencastFirstFrameTimeout = 50 * time.Millisecond
	isolateTabOwnersForTest(t)

	page := newFakeCDPPage(t, "T1")
	tabOwners.claim("T1", "S1")
	stream := httptest.NewServer(http.HandlerFunc(StreamHandler))
	defer stream.Close()

	front, _, err := websocket.DefaultDialer.Dial(
		"ws"+strings.TrimPrefix(stream.URL, "http")+"/stream?session=S1&target=T1", nil)
	if err != nil {
		t.Fatalf("连接 /stream 失败: %v", err)
	}
	defer front.Close()

	deadline := time.Now().Add(2 * time.Second)
	seenError := false
	for {
		_ = front.SetReadDeadline(deadline)
		_, data, readErr := front.ReadMessage()
		if readErr != nil {
			if !seenError {
				t.Fatalf("首帧超时关闭前没有返回明确错误: %v", readErr)
			}
			select {
			case <-page.disconnected:
			case <-time.After(2 * time.Second):
				t.Fatal("首帧超时后 StreamHandler 没有释放 page CDP")
			}
			return
		}
		var msg map[string]any
		if json.Unmarshal(data, &msg) == nil && msg["type"] == "error" {
			seenError = true
			if msg["code"] != "first_frame_timeout" {
				t.Fatalf("首帧超时缺少稳定错误码: %v", msg)
			}
			if msg["msg"] != "浏览器画面加载超时，请重新连接" {
				t.Fatalf("首帧超时错误不正确: %v", msg)
			}
		}
	}
}

func TestStreamRecoversMissingFirstFrameOnSameConnection(t *testing.T) {
	for _, tc := range []struct {
		name              string
		firstAttemptWorks bool
		closeBeforeFrame  bool
	}{
		{name: "retry_capture"},
		{name: "first_frame_cancels_retry", firstAttemptWorks: true},
		{name: "close_cancels_retry", closeBeforeFrame: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			testStreamFirstFrameRefresh(t, tc.firstAttemptWorks, tc.closeBeforeFrame)
		})
	}
}

func testStreamFirstFrameRefresh(t *testing.T, firstAttemptWorks, closeBeforeFrame bool) {
	oldBase, oldOwnersFile := CDPBase, ownersFile
	oldRefreshDelay := screencastFirstFrameRefreshDelay
	defer func() {
		CDPBase, ownersFile = oldBase, oldOwnersFile
		screencastFirstFrameRefreshDelay = oldRefreshDelay
	}()
	screencastFirstFrameRefreshDelay = 10 * time.Millisecond
	ownersFile = filepath.Join(t.TempDir(), "owners.json")
	isolateTabOwnersForTest(t)

	requests := make(chan string, 8)
	starts := 0
	page := newFakeCDPPageWithRequests(t, "T1", func(c *websocket.Conn, method string) {
		if method == "Page.captureScreenshot" {
			requests <- method
		}
		if method != "Page.startScreencast" {
			return
		}
		requests <- method
		starts++
		if firstAttemptWorks || starts == 2 {
			_ = c.WriteJSON(map[string]any{
				"method": "Page.screencastFrame",
				"params": map[string]any{
					"data":      base64.StdEncoding.EncodeToString([]byte{0xff, 0xd8, 0xff, 0xd9}),
					"sessionId": 1,
					"metadata":  map[string]any{"deviceWidth": 1280, "deviceHeight": 800},
				},
			})
		}
	})
	tabOwners.claim("T1", "S1")
	stream := httptest.NewServer(http.HandlerFunc(StreamHandler))
	defer stream.Close()

	front, _, err := websocket.DefaultDialer.Dial(
		"ws"+strings.TrimPrefix(stream.URL, "http")+"/stream?session=S1&target=T1", nil)
	if err != nil {
		t.Fatalf("连接 /stream 失败: %v", err)
	}
	defer front.Close()

	if closeBeforeFrame {
		initialCapture := time.NewTimer(2 * time.Second)
		defer initialCapture.Stop()
		for {
			select {
			case method := <-page.methods:
				if method == "Page.startScreencast" {
					_ = front.Close()
					goto closed
				}
			case <-initialCapture.C:
				t.Fatal("未开始首次采集")
			}
		}
	}

	_ = front.SetReadDeadline(time.Now().Add(2 * time.Second))
	for {
		kind, data, err := front.ReadMessage()
		if err != nil {
			t.Fatalf("没有收到真实采集首帧: %v", err)
		}
		if kind != websocket.BinaryMessage {
			continue
		}
		if len(data) < 10 {
			t.Fatalf("采集首帧过短: %d", len(data))
		}
		if w, h := int(data[0])|int(data[1])<<8, int(data[2])|int(data[3])<<8; w != 1280 || h != 800 {
			t.Fatalf("采集首帧尺寸错误: %dx%d", w, h)
		}
		if got := data[6:]; string(got) != string([]byte{0xff, 0xd8, 0xff, 0xd9}) {
			t.Fatalf("采集首帧图像数据错误: %v", got)
		}
		break
	}

closed:
	if closeBeforeFrame {
		select {
		case <-page.disconnected:
		case <-time.After(2 * time.Second):
			t.Fatal("关闭前端后没有释放 page CDP")
		}
	}
	wantStarts := 2
	if firstAttemptWorks || closeBeforeFrame {
		wantStarts = 1
	}
	deadline := time.NewTimer(2 * screencastFirstFrameRefreshDelay)
	defer deadline.Stop()
	gotStarts := 0
	for {
		select {
		case method := <-requests:
			if method != "Page.startScreencast" {
				t.Fatalf("首帧恢复不应截图: %s", method)
			}
			gotStarts++
		case <-deadline.C:
			// Drain messages queued before the deadline even if the timer won select.
			for len(requests) > 0 {
				if method := <-requests; method != "Page.startScreencast" {
					t.Fatalf("首帧恢复不应截图: %s", method)
				}
				gotStarts++
			}
			if gotStarts != wantStarts {
				t.Fatalf("采集启动次数: got=%d want=%d", gotStarts, wantStarts)
			}
			select {
			case <-page.connections:
			default:
				t.Fatal("没有建立 page CDP 连接")
			}
			select {
			case <-page.connections:
				t.Fatal("首帧恢复不应建立额外 CDP 连接")
			default:
			}
			return
		}
	}
}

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

// TestStreamClaimsUnownedExplicitTarget 回归测试死标签/重复建标签的真实 bug：
// 前端带着明确 target 连接一个存活但无主的标签（chrome-cli 创建时 claim 竞态漏
// 登记、页面自己弹出的新窗口还没被 adoptNewestOrphan 收养等路径都可能产生这种
// 无主标签）时，修复前 StreamHandler 只放行连接、从不登记归属。这个标签就一直
// 停在无主状态——下一次前端不带 target 重连（比如后端重启后的自动重连）时，
// sessionPages(session) 按归属过滤查不到它，误判"本会话没有标签"进而新建一个
// 空白 tab，把这个明明还活着、用户正在看的标签晾在一边，堆出重复的死/空标签。
func TestStreamClaimsUnownedExplicitTarget(t *testing.T) {
	oldBase, oldOwnersFile := CDPBase, ownersFile
	defer func() { CDPBase, ownersFile = oldBase, oldOwnersFile }()
	ownersFile = filepath.Join(t.TempDir(), "owners.json")
	isolateTabOwnersForTest(t)

	newFakeCDPPage(t, "T1")

	stream := httptest.NewServer(http.HandlerFunc(StreamHandler))
	defer stream.Close()

	if owner := tabOwners.ownerOf("T1"); owner != "" {
		t.Fatalf("测试前置条件不满足：T1 不应该有归属，实际 owner=%q", owner)
	}

	front, _, err := websocket.DefaultDialer.Dial(
		"ws"+strings.TrimPrefix(stream.URL, "http")+"/stream?session=S1&target=T1", nil)
	if err != nil {
		t.Fatalf("连接 /stream 失败: %v", err)
	}
	defer front.Close()

	_ = front.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, _, err := front.ReadMessage(); err != nil {
		t.Fatalf("未收到首条下行消息: %v", err)
	}

	if owner := tabOwners.ownerOf("T1"); owner != "S1" {
		t.Fatalf("显式 target 连接后应该收归发起会话，实际 owner=%q，want=%q", owner, "S1")
	}

	front2, _, err := websocket.DefaultDialer.Dial(
		"ws"+strings.TrimPrefix(stream.URL, "http")+"/stream?session=S1", nil)
	if err != nil {
		t.Fatalf("不带 target 重连失败: %v", err)
	}
	defer front2.Close()
	_ = front2.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, _, err := front2.ReadMessage(); err != nil {
		t.Fatalf("未收到首条下行消息: %v", err)
	}
	pages := sessionPages("S1")
	if len(pages) != 1 || pages[0].ID != "T1" {
		t.Fatalf("不带 target 重连应该复用会话已收归的 T1，而不是新建标签；实际 sessionPages=%v", pages)
	}
}
