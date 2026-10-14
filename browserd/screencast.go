// screencast.go：/stream 的 WebSocket 桥。移植自 Roam(ttmux) backend/browser/screencast.go，
// 逻辑原样保留（此处每一段都对应一个真实修过的体验问题，改动前先读
// ttmux docs/development/browser-mirror.md 的不变量清单）。
//
// 传输优化（针对低带宽/代理链路）：
//
//   - 二进制帧：JPEG 字节直接走 WS binary（省掉 base64 的 33% 膨胀 + 两端编解码）
//     帧格式 = [w:u16 LE][h:u16 LE][seq:u16 LE][jpeg...]
//
//   - 信用背压：服务端只保留「最新一帧」，慢链路时丢弃中间帧；客户端每显示一帧回
//     {type:'ack',n:seq} 归还信用，服务端凭信用发下一帧 → 端到端在途帧被限在 window 内，
//     杜绝旧帧在内核/代理缓冲里排队回放（"越点越卡"的根因）。
//
//   - 自适应码率（?auto=1）：以「发出→收到 ack」的耗时(deliveryMs)为信号，太慢降档、
//     有余量升档，动态调 JPEG 质量 / 分辨率(maxWidth/Height) / everyNthFrame。
//
//     CDP  → 前端：Page.startScreencast 的 JPEG 帧（二进制）
//     前端 → CDP：鼠标/键盘/滚轮/导航（仅 ?control=1 时转发输入；默认只读镜像）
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
	// 同源校验：浏览器直连时 Origin host 必须等于请求 Host；后端代理（服务端到服务端）
	// 不带 Origin，放行。
	CheckOrigin: func(r *http.Request) bool {
		origin := r.Header.Get("Origin")
		if origin == "" {
			return true
		}
		i := strings.Index(origin, "://")
		return i >= 0 && origin[i+3:] == r.Host
	},
}

// browserClip 是「浏览器内部剪贴板」：Ctrl+C 存远端当前选区，Ctrl+V 在前端读不到本机剪贴板
// （无权限/非安全上下文）时用它兜底 insertText。全局共享 → A 标签复制、B 标签粘贴也通。
var browserClip struct {
	mu   sync.Mutex
	text string
}

// cdp 是到单个 page 目标的 CDP 连接；WriteJSON 非并发安全，故加锁串行写。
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

// sendID 同 send，但返回本次请求的 CDP id，用于在响应读取循环里匹配回包（复制选区取返回值）。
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

// lvl 是一档画质/分辨率/帧率组合；自适应在 ladder 上上下移动。
type lvl struct {
	q, w, h, nth int
	name         string
}

// 自适应档位阶梯：从省流到超清。低档降分辨率/降质/抽帧，保「跟手」；高档保清晰。
var ladder = []lvl{
	{28, 960, 600, 2, "省流"},
	{40, 1280, 800, 2, "流畅"},
	{52, 1280, 800, 1, "标清"},
	{64, 1600, 1000, 1, "清晰"},
	{76, 1920, 1200, 1, "高清"},
	{90, 2560, 1600, 1, "超清"}, // 配合前端 2x 超采样让文字锐利；原为 3840x2160，单帧过大导致
	// 真实网络下传输耗时明显、容易顶到带宽上限甚至堵住同连接上的 pong/控制消息，降到
	// 2560x1600 仍比「高清」明显更清晰，但单帧字节数显著变小
}

const autoStart = 2 // 自适应初始档（标清，快速起步再按链路上探）

// keyInfo 把 DOM KeyboardEvent.key 映射到 CDP 需要的 (code, windowsVirtualKeyCode, text)。
// 只覆盖非可打印的常用键；可打印字符走 Input.insertText，不经过这里。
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

// buildFrame 打包一帧为二进制：[w][h][seq] 各 2 字节小端 + JPEG 原始字节。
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

// StreamHandler 处理 /stream 的 WebSocket 升级与 CDP 桥接。
// cursorScript 注入被镜像页：画一个鼠标箭头（白底蓝边，仿系统光标）跟随指针移动，
// 点击时在箭头尖端绽放蓝色涟漪。用户接管和 LLM 操作（都经 CDP 注入真实输入事件）
// 均会触发，观看端由此看清"谁在哪里操作"。空闲 2 秒淡出。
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

// captureScreenshotFrame returns one current JPEG without changing the page's
// viewport. Page.startScreencast doesn't always emit an initial frame for a
// static page, even though Chrome can still capture its current surface.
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
	// 会话隔离：target 缺省时取本会话第一个 tab，一个都没有则新建（归属本会话）；
	// 指定 target 时校验归属，别的会话的 tab 不给看。
	session := q.Get("session")
	targetID := q.Get("target")
	// 指定的 target 已不存在（agent/用户关掉了正在观看的那个标签）时，视同未指定重新
	// 解析——否则前端在标签消失瞬间的退避重连仍带着旧 target，targetWS 会硬报
	// "标签页不存在"，面板顶部弹红色错误。视同未指定后：有会话则回退到本会话其它标签
	// （没有就新建一个归属本会话的），无会话则回退到第一个可用标签，平滑切过去。
	if targetID != "" && !targetExists(targetID) {
		targetID = ""
	}
	// browserd 自带的 /viewer 是不带 session 的独立调试入口。Chrome 改用中性
	// 占位页启动后，这条路径也要把占位页导航到主页，但保持无会话归属。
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
			// 指定的 target 存在但无主（chrome-cli 创建时 claim 竞态漏登记、页面自己
			// 弹出的新窗口还没被 adoptNewestOrphan 收养、或任何其它路径产生的无主
			// 存活标签）：本会话既然显式点名要看它，就该算这个会话的，否则它会一直
			// 卡在无主状态——之后任何不带 target 的重连（sessionPages 按归属过滤）都
			// 找不到它，会误判"本会话没有标签"进而新建一个空白 tab，把这个明明还活
			// 着、用户正在看的标签晾在一边，堆出重复的死/空标签。
			tabOwners.claim(targetID, session)
		}
		// 当前会话已有可用目标时，本次 Chrome 启动产生的占位页不再需要。
		if placeholder := takeStartupPage(); placeholder != "" && placeholder != targetID {
			_ = closeTab(placeholder)
		}
	}
	wsURL, err := targetWS(targetID) // 空 = 第一个标签页（无会话维度的旧行为）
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
	defer trackCDPConn()() // 镜像面板占着的这条长连接不能被冻结节流算成"外部客户端在用"
	conn := &cdp{ws: back}
	control := q.Get("control") == "1"
	auto := q.Get("auto") == "1"
	defaultUA := browserUA() // 浏览器原生 UA，切回桌面时用它复位（CDP 没有 clearUserAgentOverride）

	// gorilla 不支持并发写同一连接：帧/控制/pong 都经此串行化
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

	// ── 信用背压 + 自适应共享状态 ──
	const window = 2 // 在途帧上限（兼顾隐藏 RTT 与不堆积）
	var mu sync.Mutex
	cond := sync.NewCond(&mu)
	type pend struct {
		b64  string
		w, h int
	}
	var (
		pending   *pend                // 最新一帧（未发出的），新帧覆盖旧帧 = latest-only 丢帧
		credits   = window             // 可发帧的信用，发一帧 -1，收到 ack +1
		seq       uint16               // 帧序号（与 ack 对应）
		sentAt    = map[uint16]int64{} // seq → 发出时刻，用于算 deliveryMs
		ewma      float64              // deliveryMs 的指数滑动平均（自适应控制信号）
		level     = autoStart          // 当前档位（仅 auto 模式移动）
		closed    bool
		closedCh  = make(chan struct{}) // 关闭时 close，供阻塞在共享带宽限速里的发帧 goroutine 提前退出
		frameW    = 1280                // 最近一帧/视口 CSS 宽高（流帧 metadata 缺失时补帧头用）
		frameH    = 800
		copyReqID int // 复制选区的 Runtime.evaluate 请求 id；读取循环据此匹配回包(0=无在途)
		// 视口自愈：CDP device metrics 覆盖是「最后写入者赢」，chrome-cli 截图等外部会话会把本会话
		// 的覆盖踩掉且退出后仍卡在渲染器上 → 布局重排、用户看到内容突然变大/变小。流帧 metadata
		// 偏离期望视口时防抖重设抢回。详见 ttmux docs/development/browser-mirror.md。
		expW, expH        int    // 本会话期望的视口 CSS 宽高（0 = 无覆盖，不自愈）
		reassert          func() // 重发本会话 device metrics 覆盖
		lastReassert      int64  // 上次自愈时刻(ms)；600ms 防抖，避免与另一活跃会话打乒乓
		lastStreamMs      int64  // 最近一帧正常 screencast 到达时间；流仍活跃时无需额外请求补帧
		firstFrame        = make(chan struct{})
		firstOnce         sync.Once
		firstFrameTimeout = screencastFirstFrameTimeout
	)

	// 初始档：auto 用阶梯，手动用前端给的 q，分辨率跟自适应"超清"挡对齐（2560x1600，
	// 不用 3840x2160）——同一个单帧过大导致真实网络下堵传输的问题（见 ladder 注释），
	// 手动挡位没理由比自适应的封顶还高。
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
		// cur / auto 会被前端「切画质」消息在运行中改写，故一律在锁内读，避免与切换竞态。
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

		// 严格 trailing debounce：连续输入合并为一次；正常 screencast 仍在产帧时完全不补。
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

	// 虚拟光标：往被镜像页注入轻量脚本，监听 mousemove/mousedown 画光标+点击涟漪。
	// CDP 注入的输入事件（用户接管经 Input.dispatchMouseEvent、LLM 经 playwright）都会
	// 触发 DOM 监听 → 观看端能看见"谁在哪里操作"。addScriptToEvaluateOnNewDocument 覆盖
	// 后续导航，Runtime.evaluate 覆盖当前已加载页；__bladeCur 防重复注入。
	conn.send("Page.addScriptToEvaluateOnNewDocument", map[string]any{"source": cursorScript})
	conn.send("Runtime.evaluate", map[string]any{"expression": cursorScript})

	// 只给 LLM 操作画光标：用户接管的输入都经本会话注入，注入鼠标事件前节流通知页面
	// 暂停虚拟光标（人在面板上有自己的系统光标，双光标观感怪）；LLM 经 playwright 的
	// 独立 CDP 会话注入，不触发抑制，光标照常显示。
	var lastCurHide int64
	hideCursorForUser := func() {
		// 录制中不抑制：__bladeCur 是主世界里的共享 overlay，藏起来的话录屏里也没有
		// 了；而面板本地的系统光标在页面之外，根本不进录制帧 → 用户接管期间的点击在
		// 录屏里既没有光标也没有涟漪，恰好是最需要看清的时候。代价是观看端此刻会同时
		// 看到系统光标和这个光点，短暂且位置重合，可以接受。见 record.go。
		if hasActiveRecording() {
			return
		}
		now := nowMs()
		if now-lastCurHide < 500 { // 抑制窗 1.5s、节流 500ms：连续操作最多每半秒发一次
			return
		}
		lastCurHide = now
		conn.send("Runtime.evaluate", map[string]any{"expression": "window.__bladeCurHide&&window.__bladeCurHide(1500)"})
	}

	// 活跃标签跟随：Chrome /json 按最近激活排序，首位变化 = 有页面被打开/前置
	// （LLM chrome new/goto、windowOpen 之外的路径），广播给前端让「自动跳转」能跟过去。
	// 会话隔离：只看、只广播本会话的标签，别的会话开新页不会把这边的面板拽走。
	watchDone := make(chan struct{})
	defer close(watchDone)
	go func() {
		// 活跃标签判定改用 markFront 的显式记录（frontSnapshot），不再靠 /json 的
		// pages[0] 顺序——headless Chrome 里 /json/activate 激活老标签不一定重排 /json，
		// 会导致面板不跟随（实测读 `--tab 0` 老标签偶发不跳）。gen 变了才广播。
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
			// 定位被前置的标签，且必须属于本会话（否则别把本面板拽到别会话的标签）。
			var active *target
			for i := range pages {
				if pages[i].ID == frontID {
					active = &pages[i]
					break
				}
			}
			if active == nil {
				if synced {
					// 运行中前置的是别会话（或已关）的标签 → 不广播，不拽走本面板。
					continue
				}
				// 首次连上做基线同步：还没有属于本会话的前置记录时退回 pages[0]，
				// 让刚连上的面板至少同步到会话里的一个标签（覆盖"连上时 agent 已在别 tab"）。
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

	// 手机模式：把本镜像连接对应的渲染器切到移动视口（设备指标/触摸/UA 覆盖作用于整个
	// page 渲染，故镜像里看到的就是真实移动端布局，agent 用 chrome-cli 截同一页也是移动端）。
	//
	// 关键设计：设备切换【不重连】，由前端在本条 WS 上发 {type:'emulate'} 消息现场切换。
	// CDP 的 setDeviceMetricsOverride 是「会话级」——clearDeviceMetricsOverride 只能撤销
	// 【本会话】设的覆盖，撤不掉别会话留的。同一会话 set/clear，既不泄漏也无竞态。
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
		if ua != "" { // 设备 UA 由前端按机型下发，后端只透传
			conn.send("Emulation.setUserAgentOverride", map[string]any{"userAgent": ua})
		}
	}
	// 桌面模式：用观看端的原生尺寸（前端下发的 CSS 宽高 + 真实 DPR）覆盖视口，使镜像里的
	// 桌面布局与观看端一致、随窗口大小自适应。w<=0 时退化为彻底不覆盖（用 Chrome 原生窗口尺寸）。
	applyDesktop := func(w, h int, dpr float64) {
		if w <= 0 || h <= 0 {
			mu.Lock()
			expW, expH, reassert = 0, 0, nil // 无覆盖 → 不自愈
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
		if defaultUA != "" { // 复位 UA，否则从手机切回桌面 navigator.userAgent 还卡在手机 UA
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
	overrideOn := false // 本会话当前是否设了任何视口覆盖；仅在主消息 goroutine 与其后的 defer 读写
	// prevMobile/prevUA 记当前生效的「机型态」，用于判断 emulate 是否真切换了设备/UA → 需要
	// reload 页面让 UA 嗅探的站点改出移动版（仅尺寸变化即桌面 resize 不 reload，避免刷屏）。
	prevMobile, prevUA := false, ""
	if q.Get("mobile") == "1" { // 初始态兜底（一般由前端连上后发 emulate 决定）
		applyMobile(atoiDefault(q.Get("mw"), 390), atoiDefault(q.Get("mh"), 844), atofDefault(q.Get("dpr"), 3), q.Get("ua"))
		overrideOn = true
		prevMobile, prevUA = true, q.Get("ua")
	}
	// 断开前清掉本会话覆盖（在 back.Close 之前，conn 仍可写）→ 不泄漏给后续镜像 / chrome-cli / DevTools。
	defer func() {
		if overrideOn {
			clearAll()
		}
	}()
	applyLevel(cur)

	// shutdown 是三条路径（CDP 读断开 / 前端写失败 / 前端读断开）共用的收尾漏斗：
	// 置 closed 唤醒发帧 goroutine 之外，还必须主动关掉面向前端的 WS——
	// CDP 侧断开（Chrome 崩溃/OOM 重启、标签被外部关闭）时主循环仍阻塞在
	// front.ReadMessage 上，不关的话 ping/pong 照常应答，前端看起来「已连接」
	// 但画面永久冻结；关掉才能让前端 onclose 触发自动重连。
	// 幂等（closed 双检）；WriteControl/Close 与其它读写并发安全（gorilla 文档
	// 明确保证），不经 fmu，也不影响帧管线。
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

	// CDP → 服务端：收帧即 ack Chrome（保持产帧、画面最新），最新帧塞进单槽（丢旧帧）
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
				// 被镜像页打开新窗口/标签（target=_blank、window.open、表单提交等）→
				// 新 tab 收养给本会话（页面弹的窗口归触发它的会话），再通知前端跟过去
				if msg.Method == "Page.windowOpen" {
					go adoptNewestOrphan(session)
					_ = writeJSON(map[string]any{"type": "newtab"})
					continue
				}
				// 非帧消息：可能是「复制选区」的 Runtime.evaluate 回包，按 id 匹配后转发给前端
				if msg.ID != 0 {
					mu.Lock()
					hit := copyReqID != 0 && msg.ID == copyReqID
					if hit {
						copyReqID = 0
					}
					mu.Unlock()
					if hit {
						txt := msg.Result.Result.Value
						browserClip.mu.Lock() // 存进浏览器内部剪贴板，供 Ctrl+V 兜底（不依赖本机剪贴板）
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
			// 视口自愈：帧的真实视口偏离本会话期望（容差 ±2px）→ 有外部会话踩了覆盖，防抖重设抢回。
			// 异常帧不能继续交给前端，否则即使下一帧恢复，用户仍会看到一次布局/纵横比跳变。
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
				heal() // 锁外发 CDP（conn 自带写锁），避免网络 IO 占着状态锁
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

	// 服务端 → 前端：有信用且有帧才发；解码放到发送时刻（被丢弃的帧不白解）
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
				continue // 解码失败：未占用信用，跳过
			}

			// 发送前按全局带宽预算限速（见 bandwidth.go）：多路观看连接共用一个进程级
			// 令牌桶，压住持续高吞吐的同时不影响短时突发。等待期间 CDP 会继续往
			// pending 塞更新的帧——等完之后如果 pending 已经换了新帧，改发这一帧，
			// 不然限速会把等待开始前那帧的旧内容送到前端，绕开了 latest-only 丢帧
			// 本该保证的“永远发最新”。只在这里换一次、不为换过去的帧重新排队限
			// 速，避免帧源持续快于限速时永远发不出东西。
			// closedCh 用于连接在等待期间被关闭（重连/切 target/卸载）时提前放弃：
			// 不然这条已经没人看的连接还会占着共享带宽预算，拖慢其它还在看的连接。
			//
			// waitStart 在等待开始前取——限速造成的延迟对用户是真实存在的，自适应
			// 画质环路（下面 deliveryMs 的计算基准）要能感知到，不然限速在背后压
			// 着帧率，环路却只看限速之后的网络往返，会误判链路健康甚至继续升档，
			// 帧越大限速等得越久，形成越升档越卡的恶性循环。
			waitStart := nowMs()
			if !frameBandwidth.consume(len(raw), closedCh) {
				return // 已关闭，这一帧放弃发送，不占用信用
			}
			mu.Lock()
			if pending != nil {
				p = pending
				pending = nil
				mu.Unlock()
				newRaw, derr := base64.StdEncoding.DecodeString(p.b64)
				if derr != nil {
					continue // 解码失败：未占用信用，跳过（已扣的旧帧预算不追回，可忽略）
				}
				// 换发的帧大小跟已扣款的那帧不一定一样——按差额补扣/退回，账本
				// 才能对上 writeBin 真正写出去的字节数，长期吞吐不会跑偏。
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

	// 初始档位标签（自适应显示实时档名，手动显示「手动」）
	if auto {
		_ = writeJSON(map[string]any{"type": "level", "q": ladder[level].q, "name": ladder[level].name})
	} else {
		_ = writeJSON(map[string]any{"type": "level", "q": cur.q, "name": cur.name})
	}

	// 自适应控制环：按 deliveryMs 升降档。常驻运行，每拍读 auto 决定是否调档——
	// 「切画质」不重连(见下方 quality 消息)，auto 是运行时可切换的共享态。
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
			if !auto { // 手动模式：不调档，清掉累计的升档计数
				up = 0
				mu.Unlock()
				continue
			}
			e := ewma
			lv := level
			mu.Unlock()
			if e == 0 {
				continue // 还没有测量样本
			}
			next := lv
			switch {
			case e > 350 && lv > 0: // 帧到达太慢 → 立刻降档保跟手
				next = lv - 1
				up = 0
			case e < 130 && lv < len(ladder)-1: // 有余量 → 连续两次才升档（防抖）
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
				changed := auto // 二次确认仍在自适应（期间可能被切成手动）
				if changed {
					level = next
					ewma = 0 // 换档后重新测量
				}
				mu.Unlock()
				if changed {
					applyLevel(ladder[next])
					_ = writeJSON(map[string]any{"type": "level", "q": ladder[next].q, "name": ladder[next].name})
				}
			}
		}
	}()

	// 前端 → CDP：导航任何模式都允许；鼠标/键盘仅 control 模式转发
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
		case "ping": // 测延迟，同时复用这条每秒心跳同步本会话录屏状态
			status := recordingStatus(session)
			status["type"] = "pong"
			status["t"] = ev.T
			deliveredErr, _ := status["finalize_error"].(string)
			// 只有确认这次 pong 真的写出去了才清掉 finalize_error（见
			// clearFinalizeError 的注释）：这条连接如果恰好在断线/重连，
			// writeJSON 失败，错误就该留着等下一秒的 ping 或一次 REST
			// status 查询重新投递，不能先删了再假装已经报过。
			if writeJSON(status) == nil && deliveredErr != "" {
				clearFinalizeError(session, deliveredErr)
			}
			continue
		case "ack": // 归还信用 + 记 deliveryMs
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
		case "emulate": // 设备切换：同一会话现场 set/clear，不重连 → 无泄漏/无竞态
			// 机型/UA 真变了才 reload（让 UA 嗅探站点切移动/桌面版）；纯尺寸变化(桌面 resize)不 reload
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
			} else { // 桌面：按观看端原生尺寸覆盖视口（mw/mh<=0 则彻底清除覆盖）
				dpr := ev.DPR
				if dpr == 0 {
					dpr = 1
				}
				applyDesktop(ev.MW, ev.MH, dpr)
				overrideOn = ev.MW > 0 && ev.MH > 0
			}
			prevMobile, prevUA = ev.Mobile, ev.UA
			if needReload { // UA 已先于此设好，reload 的首个请求即带新 UA → 服务端出对应版本
				conn.send("Page.reload", nil)
			}
			continue
		case "quality": // 切画质：同一连接现场改档，【不重连】。
			// 重连会重设 device metrics，其后的首帧是「视口还没稳」的畸形帧 → 画面一跳。
			// 在本连接上现场切 startScreencast 参数(只动传输画质/分辨率，不碰视口)即可根除。
			if ev.Auto {
				mu.Lock()
				auto = true
				ewma = 0 // 重新测量，让自适应环从当前链路重新上探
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
		// 刷新 tabOwners.used（touchTab，冻结节流吃的就是这个时间戳）：这条连接
		// 打开期间 markWatched 让 isWatched(id) 一直豁免冻结，但那只是"正在看不冻"，
		// 不代表 tabOwners.used 跟着更新——手动模式下真的点了/敲了这个标签，是最正
		// 经的一次"用过"信号，如果这里不刷新，用户操作完随手关掉面板
		// （unmarkWatched 一发，isWatched 豁免立刻失效），下一轮扫描会拿一个"面板刚
		// 连上时"那么老的旧时间戳去算，可能直接把刚用过的标签冻结掉。鼠标移动（不按键）
		// 排除在外——面板打开着、鼠标悬在上面不动手或者只是划过去看一眼都会连续产生
		// mousemove，不该算"用过"。是否放行改写操作现在读会话级的接管状态（见
		// human_control.go），不再依赖这里的输入事件时间戳，所以这里不用再单独记
		// 一次人工活跃。
		if ev.Type != "mouse" || ev.Sub != "move" {
			touchTab(targetID, 0)
		}
		switch ev.Type {
		case "paste": // 把文本写进远端当前焦点元素（比模拟按键更可靠）
			text := ev.Text
			if text == "" { // 前端没带本机剪贴板文本（读不到/无权限）→ 用浏览器内部剪贴板兜底
				browserClip.mu.Lock()
				text = browserClip.text
				browserClip.mu.Unlock()
			}
			if text != "" {
				conn.send("Input.insertText", map[string]any{"text": text})
				scheduleForceFrame()
			}
			continue
		case "copy": // 浏览器 → 本地：取远端页面当前选区文本，回包后前端写进本机剪贴板
			id := conn.sendID("Runtime.evaluate", map[string]any{
				// 取页面当前选区：① window 选区(选正文，最常见) ② 焦点 input/textarea 选区
				// ③ 兜底扫描所有 input/textarea——表单控件选区不进 window.getSelection，且失焦后
				//    selectionStart/End 仍留在元素上，故按元素扫描比依赖 activeElement 当前聚焦更稳。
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
				// buttons 是"此刻仍按住的键位"位掩码：down 后是 1（左键按住），
				// up 后应回 0（已松开）——写死 1 会让远端页面在 mouseup 时仍以为
				// 左键按着，画布/滑块类拖拽组件的释放逻辑判断错误。
				if ev.Sub == "down" {
					p["buttons"] = 1
					// 只在 down 时推进/重置连击计数：同一位置附近、500ms 内的连续
					// down 才算一次连击；up 复用同一次 down 算出的值，保证同一次
					// 点击的 down/up 两个事件 clickCount 一致。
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
		case "select": // 拖动框选：headless 下合成鼠标拖选无效，改用 caretRangeFromPoint 按起止坐标在远端建 Range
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
			// 可打印字符直接 insertText（最可靠，能写进输入框/contenteditable）
			if ev.Sub == "char" {
				if ev.Text != "" {
					conn.send("Input.insertText", map[string]any{"text": ev.Text})
					scheduleForceFrame()
				}
				continue
			}
			// 特殊键（回车/退格/方向键/带修饰键的组合）走 dispatchKeyEvent + 虚拟键码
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
