package main

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

var upgrader = websocket.Upgrader{
	ReadBufferSize:  4096,
	WriteBufferSize: 1 << 16,
	CheckOrigin: func(r *http.Request) bool {
		origin := r.Header.Get("Origin")
		if origin == "" {
			return true
		}
		i := strings.Index(origin, "://")
		return i >= 0 && origin[i+3:] == r.Host
	},
}

var browserClip struct {
	mu   sync.Mutex
	text string
}

type cdp struct {
	ws *websocket.Conn
	mu sync.Mutex
	id int
}

func (c *cdp) send(method string, params map[string]any) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.id++
	_ = c.ws.WriteJSON(map[string]any{"id": c.id, "method": method, "params": params})
}

func (c *cdp) sendID(method string, params map[string]any) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.id++
	id := c.id
	_ = c.ws.WriteJSON(map[string]any{"id": id, "method": method, "params": params})
	return id
}

func fail(front *websocket.Conn, msg string) {
	_ = front.WriteJSON(map[string]any{"type": "error", "msg": msg})
}

func failWithCode(front *websocket.Conn, code, msg string) {
	_ = front.WriteJSON(map[string]any{"type": "error", "code": code, "msg": msg})
}

func atoiDefault(s string, d int) int {
	if n, err := strconv.Atoi(s); err == nil {
		return n
	}
	return d
}

func atofDefault(s string, d float64) float64 {
	if f, err := strconv.ParseFloat(s, 64); err == nil {
		return f
	}
	return d
}

type lvl struct {
	q, w, h, nth int
	name         string
}

var ladder = []lvl{
	{28, 960, 600, 2, "省流"},
	{40, 1280, 800, 2, "流畅"},
	{52, 1280, 800, 1, "标清"},
	{64, 1600, 1000, 1, "清晰"},
	{76, 1920, 1200, 1, "高清"},
	{90, 2560, 1600, 1, "超清"},
}

const autoStart = 2

func keyInfo(key string) (code string, vk int, text string) {
	switch key {
	case "Enter":
		return "Enter", 13, "\r"
	case "Tab":
		return "Tab", 9, "\t"
	case "Backspace":
		return "Backspace", 8, ""
	case "Delete":
		return "Delete", 46, ""
	case "Escape":
		return "Escape", 27, ""
	case "ArrowLeft":
		return "ArrowLeft", 37, ""
	case "ArrowUp":
		return "ArrowUp", 38, ""
	case "ArrowRight":
		return "ArrowRight", 39, ""
	case "ArrowDown":
		return "ArrowDown", 40, ""
	case "Home":
		return "Home", 36, ""
	case "End":
		return "End", 35, ""
	case "PageUp":
		return "PageUp", 33, ""
	case "PageDown":
		return "PageDown", 34, ""
	}
	return "", 0, ""
}

func buildFrame(jpeg []byte, w, h int, seq uint16) []byte {
	b := make([]byte, 6+len(jpeg))
	binary.LittleEndian.PutUint16(b[0:], uint16(w))
	binary.LittleEndian.PutUint16(b[2:], uint16(h))
	binary.LittleEndian.PutUint16(b[4:], seq)
	copy(b[6:], jpeg)
	return b
}

func nowMs() int64 { return time.Now().UnixMilli() }

func absInt(n int) int {
	if n < 0 {
		return -n
	}
	return n
}

const cursorScript = `(() => {
  if (window.__bladeCur) return; window.__bladeCur = 1;
  const cur = document.createElement('div');
  // 蓝色发光光点（中心对准坐标，margin 取宽高一半）——比鼠标箭头简洁，点哪亮哪
  cur.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483647;width:14px;height:14px;' +
    'margin:-7px 0 0 -7px;border-radius:50%;background:radial-gradient(circle,#4d9bff 0%,#1f6feb 60%,rgba(31,111,235,0) 100%);' +
    'box-shadow:0 0 10px 3px rgba(31,111,235,.6);pointer-events:none;opacity:0;transition:opacity .3s;will-change:transform';
  const style = document.createElement('style');
  style.textContent = '@keyframes __bladeRip{from{transform:scale(.35);opacity:.95}to{transform:scale(2.4);opacity:0}}';
  const mount = () => {
    (document.head || document.documentElement).appendChild(style);
    (document.body || document.documentElement).appendChild(cur);
  };
  if (document.body) mount(); else addEventListener('DOMContentLoaded', mount);
  let hideTimer;
  let suppressUntil = 0; // 用户接管期间由 browserd 调 __bladeCurHide 抑制（人有自己的光标，不画双份）
  window.__bladeCurHide = (ms) => { suppressUntil = Date.now() + (ms || 1200); cur.style.opacity = '0'; };
  const show = (x, y) => {
    if (Date.now() < suppressUntil) return;
    cur.style.transform = 'translate(' + x + 'px,' + y + 'px)';
    cur.style.opacity = '1';
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => { cur.style.opacity = '0'; }, 2000);
  };
  addEventListener('mousemove', (e) => show(e.clientX, e.clientY), { capture: true, passive: true });
  addEventListener('mousedown', (e) => {
    if (Date.now() < suppressUntil) return; // 人点击时面板本地已有涟漪反馈
    show(e.clientX, e.clientY);
    const rip = document.createElement('div');
    rip.style.cssText = 'position:fixed;z-index:2147483646;left:' + (e.clientX - 12) + 'px;top:' + (e.clientY - 12) +
      'px;width:24px;height:24px;border-radius:50%;border:3px solid #1f6feb;pointer-events:none;' +
      'animation:__bladeRip .5s ease-out forwards';
    (document.body || document.documentElement).appendChild(rip);
    setTimeout(() => rip.remove(), 600);
  }, { capture: true, passive: true });
})()`

var screencastFirstFrameTimeout = 8 * time.Second

const screencastFirstFrameFallbackDelay = 750 * time.Millisecond

func captureScreenshotFrame(wsURL string, quality int) ([]byte, error) {
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	const requestID = 1
	if err := conn.WriteJSON(map[string]any{
		"id":     requestID,
		"method": "Page.captureScreenshot",
		"params": map[string]any{"format": "jpeg", "quality": quality, "captureBeyondViewport": false},
	}); err != nil {
		return nil, err
	}
	for {
		var response struct {
			ID     int `json:"id"`
			Result struct {
				Data string `json:"data"`
			} `json:"result"`
			Error any `json:"error"`
		}
		if err := conn.ReadJSON(&response); err != nil {
			return nil, err
		}
		if response.ID != requestID {
			continue
		}
		if response.Error != nil {
			return nil, fmt.Errorf("Page.captureScreenshot failed: %v", response.Error)
		}
		jpeg, err := base64.StdEncoding.DecodeString(response.Result.Data)
		if err != nil {
			return nil, err
		}
		if len(jpeg) == 0 {
			return nil, fmt.Errorf("Page.captureScreenshot returned an empty image")
		}
		return jpeg, nil
	}
}

func StreamHandler(w http.ResponseWriter, r *http.Request) {
	front, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer front.Close()
	viewers.Add(1)
	touchBusy()
	defer func() { viewers.Add(-1); touchBusy() }()

	q := r.URL.Query()

	if err := ensureChrome(); err != nil {
		fail(front, err.Error())
		return
	}
	session := q.Get("session")
	targetID := q.Get("target")
	if targetID != "" && !targetExists(targetID) {
		targetID = ""
	}
	if session == "" && targetID == "" {
		id := takeStartupPage()
		if id != "" && targetExists(id) {
			if err := tabNavigate(id, homeURL()); err != nil {
				_ = closeTab(id)
				fail(front, "初始化浏览器标签页失败: "+err.Error())
				return
			}
			targetID = id
		}
	}
	if session != "" {
		if targetID == "" {
			if owned := sessionPages(session); len(owned) > 0 {
				targetID = owned[0].ID
			} else {
				id := takeStartupPage()
				if id != "" && targetExists(id) {
					if err := tabNavigate(id, homeURL()); err != nil {
						_ = closeTab(id)
						fail(front, "初始化会话标签页失败: "+err.Error())
						return
					}
					tabOwners.claim(id, session)
					enforceTabCaps(session, id)
					targetID = id
				} else {
					enforceTabCaps(session, "")
					var err error
					id, err = newTab(homeURL())
					if err != nil {
						fail(front, "新建会话标签页失败: "+err.Error())
						return
					}
					tabOwners.claim(id, session)
					targetID = id
				}
			}
		} else if owner := tabOwners.ownerOf(targetID); owner != "" && owner != session {
			fail(front, "该标签页归属其他会话")
			return
		} else if owner == "" {
			tabOwners.claim(targetID, session)
		}
		if placeholder := takeStartupPage(); placeholder != "" && placeholder != targetID {
			_ = closeTab(placeholder)
		}
	}
	wsURL, err := targetWS(targetID)
	if err != nil {
		fail(front, err.Error())
		return
	}
	// lifecycle active 只代表页面不再冻结，不会把 hidden 的后台标签真正前置。
	// 没有录屏占用 Chrome 全局前台时，先唤醒再 activate，保证 startScreencast
	// 连接的是 Chrome 正在渲染的目标。录屏期间被动打开另一个 session 的镜像
	// 不能抢前台：record.go 跟随全局前台采集，抢走会造成录屏缺帧或提前结束。
	// 用户显式接管后的标签切换仍通过 /tabs/{id}/activate 前置。
	touchTab(targetID, 0)
	if targetID != "" {
		currentFront, _ := frontSnapshot()
		if targetID != currentFront && hasActiveRecording() {
			failWithCode(front, "recording_front_busy", "另一个浏览器任务正在录制，结束后将自动恢复画面")
			return
		}
		if targetID != currentFront {
			if err := activateTab(targetID); err != nil {
				fail(front, "激活镜像标签页失败: "+err.Error())
				return
			}
		}
	}
	markWatched(targetID)
	defer unmarkWatched(targetID)
	back, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		fail(front, "连接 Chrome 失败: "+err.Error())
		return
	}
	defer back.Close()
	defer trackCDPConn()()
	conn := &cdp{ws: back}
	control := q.Get("control") == "1"
	auto := q.Get("auto") == "1"
	defaultUA := browserUA()

	var fmu sync.Mutex
	writeJSON := func(v any) error {
		fmu.Lock()
		defer fmu.Unlock()
		return front.WriteJSON(v)
	}
	writeBin := func(b []byte) error {
		fmu.Lock()
		defer fmu.Unlock()
		// 纯粹的死连接兜底，不是"慢就丢帧继续"的机制：WS 一帧的写入一旦中途被
		// deadline 打断，连接在协议层面已经写坏了（半截帧，对端解析器会错乱），
		// 唯一正确动作是当错误处理——调用方（发帧 goroutine）本来就会在 writeBin
		// 出错时 shutdown() 整条连接，前端会自动重连。这里给的是一个足够宽松的
		// 上限（真实慢速网络下的正常大图传输不该碰到），只用来防止对端已经消失
		// （网线拔了之类，TCP 还没探测到）时写入方永久卡死、锁永远拿不回来。
		_ = front.SetWriteDeadline(time.Now().Add(10 * time.Second))
		err := front.WriteMessage(websocket.BinaryMessage, b)
		_ = front.SetWriteDeadline(time.Time{})
		return err
	}

	const window = 2
	var mu sync.Mutex
	cond := sync.NewCond(&mu)
	type pend struct {
		b64  string
		w, h int
	}
	var (
		pending   *pend
		credits   = window
		seq       uint16
		sentAt    = map[uint16]int64{}
		ewma      float64
		level     = autoStart
		closed    bool
		closedCh  = make(chan struct{})
		frameW    = 1280
		frameH    = 800
		copyReqID int
		expW, expH        int
		reassert          func()
		lastReassert      int64
		lastStreamMs      int64
		firstFrame        = make(chan struct{})
		firstOnce         sync.Once
		firstFrameTimeout = screencastFirstFrameTimeout
	)

	cur := ladder[autoStart]
	if !auto {
		qv := atoiDefault(q.Get("q"), 80)
		if qv < 10 {
			qv = 10
		} else if qv > 100 {
			qv = 100
		}
		cur = lvl{q: qv, w: 2560, h: 1600, nth: 1, name: "手动"}
	}
	applyLevel := func(l lvl) {
		conn.send("Page.startScreencast", map[string]any{
			"format": "jpeg", "quality": l.q,
			"maxWidth": l.w, "maxHeight": l.h, "everyNthFrame": l.nth,
		})
	}
	setFrameSize := func(w, h int) {
		if w <= 0 || h <= 0 {
			return
		}
		mu.Lock()
		frameW, frameH = w, h
		mu.Unlock()
	}
	// 强制补帧 = 重发 Page.startScreencast（无需 stop）。Chrome 收到后立即吐一帧当前画面，
	// 走与流帧完全相同的管线（同 metadata/同降采样）→ 天然像素级一致。
	// 绝不能用 Page.captureScreenshot：它 fromSurface 出图，模拟视口高于 Chrome 窗口时
	// 会临时改表面尺寸 → 真实视口被扰动 → 页面重排、画面缩成一块乱跳。
	forceFrame := func() {
		mu.Lock()
		if closed {
			mu.Unlock()
			return
		}
		l := cur
		if auto && level >= 0 && level < len(ladder) {
			l = ladder[level]
		}
		mu.Unlock()
		applyLevel(l)
	}
	var refreshMu sync.Mutex
	refreshVersion := 0
	lastForced := time.Time{}
	scheduleForceFrame := func() {
		refreshMu.Lock()
		refreshVersion++
		version := refreshVersion
		refreshMu.Unlock()

		go func() {
			time.Sleep(150 * time.Millisecond)
			refreshMu.Lock()
			if version != refreshVersion || time.Since(lastForced) < 500*time.Millisecond {
				refreshMu.Unlock()
				return
			}
			mu.Lock()
			streamQuiet := nowMs()-lastStreamMs >= 250
			mu.Unlock()
			if streamQuiet {
				lastForced = time.Now()
			}
			refreshMu.Unlock()
			if streamQuiet {
				forceFrame()
			}
		}()
	}
	conn.send("Page.enable", nil)
	// Headless Chrome can keep an activated page hidden, freezing its live frames.
	conn.send("Emulation.setFocusEmulationEnabled", map[string]any{"enabled": true})

	conn.send("Page.addScriptToEvaluateOnNewDocument", map[string]any{"source": cursorScript})
	conn.send("Runtime.evaluate", map[string]any{"expression": cursorScript})

	var lastCurHide int64
	hideCursorForUser := func() {
		if hasActiveRecording() {
			return
		}
		now := nowMs()
		if now-lastCurHide < 500 {
			return
		}
		lastCurHide = now
		conn.send("Runtime.evaluate", map[string]any{"expression": "window.__bladeCurHide&&window.__bladeCurHide(1500)"})
	}

	watchDone := make(chan struct{})
	defer close(watchDone)
	go func() {
		lastGen := uint64(0)
		synced := false
		tick := time.NewTicker(1 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-watchDone:
				return
			case <-tick.C:
			}
			pages := sessionPages(session)
			if len(pages) == 0 {
				continue
			}
			frontID, gen := frontSnapshot()
			if synced && gen == lastGen {
				continue
			}
			lastGen = gen
			var active *target
			for i := range pages {
				if pages[i].ID == frontID {
					active = &pages[i]
					break
				}
			}
			if active == nil {
				if synced {
					continue
				}
				active = &pages[0]
			}
			synced = true
			list := make([]map[string]any, 0, len(pages))
			for _, p := range pages {
				list = append(list, map[string]any{"id": p.ID, "title": p.Title, "url": p.URL})
			}
			if writeJSON(map[string]any{"type": "active", "id": active.ID, "url": active.URL, "tabs": list}) != nil {
				return
			}
		}
	}()

	applyMobile := func(mw, mh int, dpr float64, ua string) {
		setFrameSize(mw, mh)
		metrics := map[string]any{
			"width": mw, "height": mh, "deviceScaleFactor": dpr, "mobile": true,
			"screenWidth": mw, "screenHeight": mh,
		}
		mu.Lock()
		expW, expH = mw, mh
		reassert = func() { conn.send("Emulation.setDeviceMetricsOverride", metrics) }
		mu.Unlock()
		conn.send("Emulation.setDeviceMetricsOverride", metrics)
		conn.send("Emulation.setTouchEmulationEnabled", map[string]any{"enabled": true, "maxTouchPoints": 5})
		conn.send("Emulation.setEmitTouchEventsForMouse", map[string]any{"enabled": true, "configuration": "mobile"})
		if ua != "" {
			conn.send("Emulation.setUserAgentOverride", map[string]any{"userAgent": ua})
		}
	}
	applyDesktop := func(w, h int, dpr float64) {
		if w <= 0 || h <= 0 {
			mu.Lock()
			expW, expH, reassert = 0, 0, nil
			mu.Unlock()
			conn.send("Emulation.clearDeviceMetricsOverride", nil)
		} else {
			setFrameSize(w, h)
			metrics := map[string]any{
				"width": w, "height": h, "deviceScaleFactor": dpr, "mobile": false,
				"screenWidth": w, "screenHeight": h,
			}
			mu.Lock()
			expW, expH = w, h
			reassert = func() { conn.send("Emulation.setDeviceMetricsOverride", metrics) }
			mu.Unlock()
			conn.send("Emulation.setDeviceMetricsOverride", metrics)
		}
		conn.send("Emulation.setTouchEmulationEnabled", map[string]any{"enabled": false})
		conn.send("Emulation.setEmitTouchEventsForMouse", map[string]any{"enabled": false})
		if defaultUA != "" {
			conn.send("Emulation.setUserAgentOverride", map[string]any{"userAgent": defaultUA})
		}
	}
	clearAll := func() {
		mu.Lock()
		expW, expH, reassert = 0, 0, nil
		mu.Unlock()
		conn.send("Emulation.clearDeviceMetricsOverride", nil)
		conn.send("Emulation.setTouchEmulationEnabled", map[string]any{"enabled": false})
		conn.send("Emulation.setEmitTouchEventsForMouse", map[string]any{"enabled": false})
		if defaultUA != "" {
			conn.send("Emulation.setUserAgentOverride", map[string]any{"userAgent": defaultUA})
		}
	}
	overrideOn := false
	prevMobile, prevUA := false, ""
	if q.Get("mobile") == "1" {
		applyMobile(atoiDefault(q.Get("mw"), 390), atoiDefault(q.Get("mh"), 844), atofDefault(q.Get("dpr"), 3), q.Get("ua"))
		overrideOn = true
		prevMobile, prevUA = true, q.Get("ua")
	}
	defer func() {
		if overrideOn {
			clearAll()
		}
	}()
	applyLevel(cur)

	shutdown := func() {
		mu.Lock()
		if closed {
			mu.Unlock()
			return
		}
		closed = true
		close(closedCh)
		cond.Broadcast()
		mu.Unlock()
		_ = front.WriteControl(websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.CloseGoingAway, "browser disconnected"),
			time.Now().Add(time.Second))
		_ = front.Close()
	}
	go func() {
		select {
		case <-firstFrame:
			return
		case <-closedCh:
			return
		case <-time.After(firstFrameTimeout):
			_ = writeJSON(map[string]any{
				"type": "error",
				"code": "first_frame_timeout",
				"msg":  "浏览器画面加载超时，请重新连接",
			})
			shutdown()
		}
	}()

	go func() {
		defer shutdown()
		for {
			_, data, err := back.ReadMessage()
			if err != nil {
				return
			}
			var msg struct {
				ID     int    `json:"id"`
				Method string `json:"method"`
				Params struct {
					Data      string `json:"data"`
					SessionID int    `json:"sessionId"`
					Metadata  struct {
						DeviceWidth  float64 `json:"deviceWidth"`
						DeviceHeight float64 `json:"deviceHeight"`
					} `json:"metadata"`
				} `json:"params"`
				Result struct {
					Result struct {
						Value string `json:"value"`
					} `json:"result"`
				} `json:"result"`
			}
			if json.Unmarshal(data, &msg) != nil {
				continue
			}
			if msg.Method != "Page.screencastFrame" {
				if msg.Method == "Page.windowOpen" {
					go adoptNewestOrphan(session)
					_ = writeJSON(map[string]any{"type": "newtab"})
					continue
				}
				if msg.ID != 0 {
					mu.Lock()
					hit := copyReqID != 0 && msg.ID == copyReqID
					if hit {
						copyReqID = 0
					}
					mu.Unlock()
					if hit {
						txt := msg.Result.Result.Value
						browserClip.mu.Lock()
						browserClip.text = txt
						browserClip.mu.Unlock()
						_ = writeJSON(map[string]any{"type": "copied", "text": txt})
					}
				}
				continue
			}
			conn.send("Page.screencastFrameAck", map[string]any{"sessionId": msg.Params.SessionID})
			var heal func()
			mu.Lock()
			w, h := int(msg.Params.Metadata.DeviceWidth), int(msg.Params.Metadata.DeviceHeight)
			if w > 0 && h > 0 {
				frameW, frameH = w, h
			} else {
				w, h = frameW, frameH
			}
			lastStreamMs = nowMs()
			mismatched := expW > 0 && w > 0 && (absInt(w-expW) > 2 || absInt(h-expH) > 2)
			if mismatched &&
				nowMs()-lastReassert > 600 && reassert != nil {
				lastReassert = nowMs()
				heal = reassert
			}
			if !mismatched {
				pending = &pend{b64: msg.Params.Data, w: w, h: h}
				firstOnce.Do(func() { close(firstFrame) })
				cond.Signal()
			}
			mu.Unlock()
			if heal != nil {
				heal()
			}
		}
	}()
	go func() {
		timer := time.NewTimer(screencastFirstFrameFallbackDelay)
		defer timer.Stop()
		select {
		case <-firstFrame:
			return
		case <-closedCh:
			return
		case <-timer.C:
		}
		mu.Lock()
		quality := cur.q
		mu.Unlock()
		jpeg, err := captureScreenshotFrame(wsURL, quality)
		if err != nil {
			log.Printf("browser 首帧截图兜底失败 target=%s: %v", targetID, err)
			return
		}
		mu.Lock()
		defer mu.Unlock()
		select {
		case <-firstFrame:
			return
		case <-closedCh:
			return
		default:
		}
		pending = &pend{b64: base64.StdEncoding.EncodeToString(jpeg), w: frameW, h: frameH}
		firstOnce.Do(func() { close(firstFrame) })
		cond.Signal()
	}()

	go func() {
		for {
			mu.Lock()
			for (pending == nil || credits <= 0) && !closed {
				cond.Wait()
			}
			if closed {
				mu.Unlock()
				return
			}
			p := pending
			pending = nil
			mu.Unlock()

			raw, derr := base64.StdEncoding.DecodeString(p.b64)
			if derr != nil {
				continue
			}

			waitStart := nowMs()
			if !frameBandwidth.consume(len(raw), closedCh) {
				return
			}
			mu.Lock()
			if pending != nil {
				p = pending
				pending = nil
				mu.Unlock()
				newRaw, derr := base64.StdEncoding.DecodeString(p.b64)
				if derr != nil {
					continue
				}
				frameBandwidth.adjust(len(newRaw) - len(raw))
				raw = newRaw
				mu.Lock()
			}
			credits--
			seq++
			s := seq
			sentAt[s] = waitStart
			mu.Unlock()

			if writeBin(buildFrame(raw, p.w, p.h, s)) != nil {
				shutdown()
				return
			}
		}
	}()

	if auto {
		_ = writeJSON(map[string]any{"type": "level", "q": ladder[level].q, "name": ladder[level].name})
	} else {
		_ = writeJSON(map[string]any{"type": "level", "q": cur.q, "name": cur.name})
	}

	go func() {
		t := time.NewTicker(1500 * time.Millisecond)
		defer t.Stop()
		up := 0
		for {
			<-t.C
			mu.Lock()
			if closed {
				mu.Unlock()
				return
			}
			if !auto {
				up = 0
				mu.Unlock()
				continue
			}
			e := ewma
			lv := level
			mu.Unlock()
			if e == 0 {
				continue
			}
			next := lv
			switch {
			case e > 350 && lv > 0:
				next = lv - 1
				up = 0
			case e < 130 && lv < len(ladder)-1:
				up++
				if up >= 2 {
					next = lv + 1
					up = 0
				}
			default:
				up = 0
			}
			if next != lv {
				mu.Lock()
				changed := auto
				if changed {
					level = next
					ewma = 0
				}
				mu.Unlock()
				if changed {
					applyLevel(ladder[next])
					_ = writeJSON(map[string]any{"type": "level", "q": ladder[next].q, "name": ladder[next].name})
				}
			}
		}
	}()

	defer shutdown()
	// 双击/三击识别：CDP 的 Input.dispatchMouseEvent 不会像真实操作系统那样按时间间隔
	// 自动把连续两次 mousePressed 合成 dblclick——clickCount 必须由调用方显式声明，
	// 否则页面上绑定的 dblclick 处理器永远收不到事件（本连接单 goroutine 处理，
	// 用普通局部变量即可，无需加锁）。agent 侧走 playwright 走独立 CDP 会话，
	// 自己会正确传 clickCount，不受此影响。
	var lastClickAt int64
	var lastClickX, lastClickY float64
	var lastClickButton string
	clickStreak := 0
	for {
		_, data, err := front.ReadMessage()
		if err != nil {
			return
		}
		var ev struct {
			Type      string  `json:"type"`
			Sub       string  `json:"sub"`
			X         float64 `json:"x"`
			Y         float64 `json:"y"`
			Button    string  `json:"button"`
			Buttons   int     `json:"buttons"` // 当前按下的鼠标键位掩码(1=左)，move 带上才算拖动
			X1        float64 `json:"x1"`      // select：拖动起点（页面 CSS 坐标）
			Y1        float64 `json:"y1"`
			X2        float64 `json:"x2"` // select：拖动当前点/终点
			Y2        float64 `json:"y2"`
			DeltaX    float64 `json:"deltaX"`
			DeltaY    float64 `json:"deltaY"`
			Key       string  `json:"key"`
			Text      string  `json:"text"`
			Modifiers int     `json:"modifiers"`
			URL       string  `json:"url"`
			T         float64 `json:"t"`
			N         uint16  `json:"n"`      // ack 的帧序号
			Mobile    bool    `json:"mobile"` // emulate：true=手机模式
			MW        int     `json:"mw"`     // 移动视口宽（CSS px）
			MH        int     `json:"mh"`     // 移动视口高
			DPR       float64 `json:"dpr"`    // 设备像素比
			UA        string  `json:"ua"`     // 移动 UA
			Auto      bool    `json:"auto"`   // quality：true=自适应
			Q         int     `json:"q"`      // quality：手动 JPEG 质量(10~100)
		}
		if json.Unmarshal(data, &ev) != nil {
			continue
		}
		switch ev.Type {
		case "ping":
			status := recordingStatus(session)
			status["type"] = "pong"
			status["t"] = ev.T
			deliveredErr, _ := status["finalize_error"].(string)
			if writeJSON(status) == nil && deliveredErr != "" {
				clearFinalizeError(session, deliveredErr)
			}
			continue
		case "ack":
			mu.Lock()
			if ts, ok := sentAt[ev.N]; ok {
				d := float64(nowMs() - ts)
				delete(sentAt, ev.N)
				if ewma == 0 {
					ewma = d
				} else {
					ewma = ewma*0.7 + d*0.3
				}
			}
			if credits < window {
				credits++
			}
			cond.Signal()
			mu.Unlock()
			continue
		case "nav":
			if ev.URL != "" {
				conn.send("Page.navigate", map[string]any{"url": ev.URL})
				scheduleForceFrame()
			}
			continue
		case "refresh":
			scheduleForceFrame()
			continue
		case "emulate":
			needReload := ev.Mobile != prevMobile || ev.UA != prevUA
			if ev.Mobile {
				mw, mh, dpr := ev.MW, ev.MH, ev.DPR
				if mw == 0 {
					mw = 390
				}
				if mh == 0 {
					mh = 844
				}
				if dpr == 0 {
					dpr = 3
				}
				applyMobile(mw, mh, dpr, ev.UA)
				overrideOn = true
			} else {
				dpr := ev.DPR
				if dpr == 0 {
					dpr = 1
				}
				applyDesktop(ev.MW, ev.MH, dpr)
				overrideOn = ev.MW > 0 && ev.MH > 0
			}
			prevMobile, prevUA = ev.Mobile, ev.UA
			if needReload {
				conn.send("Page.reload", nil)
			}
			continue
		case "quality":
			if ev.Auto {
				mu.Lock()
				auto = true
				ewma = 0
				l := ladder[level]
				mu.Unlock()
				applyLevel(l)
				_ = writeJSON(map[string]any{"type": "level", "q": l.q, "name": l.name})
			} else {
				qv := ev.Q
				if qv < 10 {
					qv = 10
				} else if qv > 100 {
					qv = 100
				}
				mu.Lock()
				auto = false
				cur = lvl{q: qv, w: 2560, h: 1600, nth: 1, name: "手动"}
				l := cur
				mu.Unlock()
				applyLevel(l)
				_ = writeJSON(map[string]any{"type": "level", "q": l.q, "name": l.name})
			}
			continue
		}
		if !control {
			continue
		}
		if ev.Type != "mouse" || ev.Sub != "move" {
			touchTab(targetID, 0)
		}
		switch ev.Type {
		case "paste":
			text := ev.Text
			if text == "" {
				browserClip.mu.Lock()
				text = browserClip.text
				browserClip.mu.Unlock()
			}
			if text != "" {
				conn.send("Input.insertText", map[string]any{"text": text})
				scheduleForceFrame()
			}
			continue
		case "copy":
			id := conn.sendID("Runtime.evaluate", map[string]any{
				"expression": `(function(){var s=window.getSelection().toString();if(s)return s;` +
					`function pick(a){return a&&(a.tagName==='INPUT'||a.tagName==='TEXTAREA')&&a.selectionStart!=null&&a.selectionEnd>a.selectionStart?a.value.substring(a.selectionStart,a.selectionEnd):'';}` +
					`var r=pick(document.activeElement);if(r)return r;` +
					`var els=document.querySelectorAll('input,textarea');` +
					`for(var i=0;i<els.length;i++){r=pick(els[i]);if(r)return r;}return '';})()`,
				"returnByValue": true,
			})
			mu.Lock()
			copyReqID = id
			mu.Unlock()
			continue
		case "mouse":
			t := map[string]string{"down": "mousePressed", "up": "mouseReleased", "move": "mouseMoved"}[ev.Sub]
			if t == "" {
				continue
			}
			hideCursorForUser()
			p := map[string]any{"type": t, "x": ev.X, "y": ev.Y, "modifiers": ev.Modifiers}
			if ev.Sub != "move" {
				btn := ev.Button
				if btn == "" {
					btn = "left"
				}
				p["button"] = btn
				if ev.Sub == "down" {
					p["buttons"] = 1
					now := nowMs()
					dx, dy := ev.X-lastClickX, ev.Y-lastClickY
					if dx < 0 {
						dx = -dx
					}
					if dy < 0 {
						dy = -dy
					}
					if btn == lastClickButton && now-lastClickAt <= 500 && dx <= 24 && dy <= 24 {
						clickStreak++
						if clickStreak > 3 {
							clickStreak = 1
						}
					} else {
						clickStreak = 1
					}
					lastClickAt, lastClickX, lastClickY, lastClickButton = now, ev.X, ev.Y, btn
				} else {
					p["buttons"] = 0
				}
				if clickStreak == 0 {
					clickStreak = 1
				}
				p["clickCount"] = clickStreak
			} else {
				// 移动时带住按下的键位（1=左键），否则 Chrome 当成悬停 → 拖滑块/画布/拖拽都失效
				p["buttons"] = ev.Buttons
			}
			conn.send("Input.dispatchMouseEvent", p)
			if ev.Sub != "move" {
				scheduleForceFrame()
			}
		case "select":
			conn.send("Runtime.evaluate", map[string]any{
				"expression": fmt.Sprintf(`(function(x1,y1,x2,y2){var s=window.getSelection();s.removeAllRanges();`+
					`var a=document.caretRangeFromPoint(x1,y1),b=document.caretRangeFromPoint(x2,y2);if(!a||!b)return;`+
					`var r=document.createRange();r.setStart(a.startContainer,a.startOffset);r.setEnd(b.startContainer,b.startOffset);`+
					`if(r.collapsed){r.setStart(b.startContainer,b.startOffset);r.setEnd(a.startContainer,a.startOffset);}`+
					`s.addRange(r);})(%g,%g,%g,%g)`, ev.X1, ev.Y1, ev.X2, ev.Y2),
			})
			scheduleForceFrame()
		case "wheel":
			conn.send("Input.dispatchMouseEvent", map[string]any{
				"type": "mouseWheel", "x": ev.X, "y": ev.Y,
				"deltaX": ev.DeltaX, "deltaY": ev.DeltaY, "modifiers": ev.Modifiers,
			})
			scheduleForceFrame()
		case "key":
			if ev.Sub == "char" {
				if ev.Text != "" {
					conn.send("Input.insertText", map[string]any{"text": ev.Text})
					scheduleForceFrame()
				}
				continue
			}
			typ := "keyDown"
			if ev.Sub == "up" {
				typ = "keyUp"
			}
			code, vk, text := keyInfo(ev.Key)
			p := map[string]any{
				"type": typ, "key": ev.Key, "code": code,
				"windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk,
				"modifiers": ev.Modifiers,
			}
			if text != "" {
				p["text"] = text
			}
			conn.send("Input.dispatchKeyEvent", p)
			if ev.Sub == "up" {
				scheduleForceFrame()
			}
		}
	}
}
