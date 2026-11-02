package main

import (
	"encoding/json"
	"net/http"
	"strconv"
	"time"
)

func writeData(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"data": v})
}

func writeErr(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"message": msg}})
}

func reply(w http.ResponseWriter, err error) {
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeData(w, map[string]any{"ok": true})
}

// Health 报告 Chrome 当前是否可用、CDP 地址、最近一次启动失败原因。
// 后端代理也用它触发 ensureChrome 预热（?ensure=1）。
func Health(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	if r.URL.Query().Get("ensure") == "1" {
		_ = ensureChrome(r.Context())
	}
	statusMu.Lock()
	e, pw, pu := lastErr, profileWarn, profileUsed
	statusMu.Unlock()
	recording := hasActiveRecording()
	if session := r.URL.Query().Get("session"); session != "" {
		recording = sessionHasActiveRecording(session)
	}
	writeData(w, map[string]any{
		"alive": alive(), "cdp": CDPBase, "viewers": viewers.Load(), "error": e,
		"recording": recording,
		"profile":   pu, "profile_warning": pw,
	})
}

func tabHumanActive(tabID string) bool {
	return manualControl.active(tabOwners.ownerOf(tabID))
}

// Tabs 列出 page 标签页。带 ?session= 时只列归属该会话的（会话隔离视图），
// 不带时列全部并附带归属信息（chrome CLI 判无主/收养用）。
func Tabs(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	if err := ensureChrome(r.Context()); err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	session := r.URL.Query().Get("session")
	pages := sessionPages(session)
	out := make([]map[string]any, 0, len(pages))
	for _, t := range pages {
		item := map[string]any{"id": t.ID, "title": t.Title, "url": t.URL}
		item["lastUsed"] = tabOwners.lastUsed(t.ID)
		item["humanActive"] = tabHumanActive(t.ID)
		if session == "" {
			item["session"] = tabOwners.ownerOf(t.ID)
		}
		out = append(out, item)
	}
	writeData(w, out)
}

func readURL(r *http.Request) string {
	var body struct {
		URL string `json:"url"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	return body.URL
}

func guardTab(w http.ResponseWriter, r *http.Request) (string, bool) {
	id := r.PathValue("id")
	session := r.URL.Query().Get("session")
	if session != "" {
		if owner := tabOwners.ownerOf(id); owner != "" && owner != session {
			writeErr(w, http.StatusForbidden, "该标签页归属其他会话")
			return id, false
		}
	}
	touchTab(id, 0)
	return id, true
}

const tabCreationLeaseTTL = 10 * time.Second

// TabCreationLease 供 chrome-cli 的 `chrome new` 在 ctx.new_page()（自己的
// Playwright 连接直接建页面，不经过 NewTab）之前调用：给这个会话占一个"我正在
// 建标签"的位置，租约到期前 otherSessionOwnsTabs 对别的会话会保守地当成"有
// 冲突"，防止页面已经在 Chrome 里存在、但还没轮到 claim_tab 登记这段窗口被一次
// 没带 --confirm 的 shutdown 连带杀掉。租约自然过期（不需要显式"释放"调用）：
// chrome-cli 半路崩了也不会永久卡住后续的 shutdown。
//
// 也持有 shutdownGuardMu：不然这次登记本身可能夹在 ShutdownHandler 已经查过
// "没有别的会话在建标签"、还没真正调用 Shutdown() 之间落地——那种情况下租约
// 记上了也没用，这次 shutdown 已经决定要放行了。跟 NewTab/ClaimTab 拿的是
// 同一把锁，效果是：只要有 shutdown 正在检查/执行，新租约请求就老实等着，
// 等它结束后再登记，保证不会被"刚好错过检查窗口"。
func TabCreationLease(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	shutdownGuardMu.Lock()
	defer shutdownGuardMu.Unlock()
	session := r.URL.Query().Get("session")
	if session == "" {
		writeErr(w, http.StatusBadRequest, "缺少 session 参数")
		return
	}
	markCreationLease(session, time.Now().Add(tabCreationLeaseTTL).UnixMilli())
	writeData(w, map[string]any{"ok": true})
}

// NewTab 新建一个标签页（body 可选 {"url": "..."}；?session= 登记归属并按会话执行上限）。
//
// 全程持有 shutdownGuardMu（见 sessions.go 注释）：跟 ShutdownHandler 的
// "检查有没有别的会话在用 + 真正关闭"这段互斥，不然标签刚创建、还没来得及在
// tabOwners 里登记，就可能被一次没带 --confirm 的 shutdown（此时检查看不到
// 这个还没登记的标签）连带杀掉。
func NewTab(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	shutdownGuardMu.Lock()
	defer shutdownGuardMu.Unlock()
	if err := ensureChrome(r.Context()); err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	url := readURL(r)
	if url == "" || url == "about:blank" {
		url = homeURL()
	}
	session := r.URL.Query().Get("session")
	enforceTabCaps(session, "")
	id, err := newTab(url)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	tabOwners.claim(id, session)
	writeData(w, map[string]any{"ok": true, "id": id})
}

// ClaimTab 把已存在的标签页登记给会话（chrome CLI 经 playwright 自建 page 后注册）。
// 已归属其他会话时 403；登记后按会话执行上限。全程持有 shutdownGuardMu，理由
// 同 NewTab：标签在 Chrome 里已经存在但还没登记的这段窗口，一样可能被一次
// 没带 --confirm 的 shutdown 连带杀掉。
func ClaimTab(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	shutdownGuardMu.Lock()
	defer shutdownGuardMu.Unlock()
	id, ok := guardTab(w, r)
	if !ok {
		return
	}
	session := r.URL.Query().Get("session")
	if session == "" {
		writeErr(w, http.StatusBadRequest, "缺少 session 参数")
		return
	}
	tabOwners.claim(id, session)
	enforceTabCaps(session, id)
	reply(w, nil)
}

// CloseTab 关闭指定标签页。只经镜像面板的"×"按钮调用（人工操作，chrome-cli
// 的 close 动词走自己的 Playwright 连接直接 p.close()，不经过这个端点）。
func CloseTab(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	id, ok := guardTab(w, r)
	if !ok {
		return
	}
	reply(w, closeTab(id))
}

// TabBack / TabForward / TabReload / TabActivate / TabNavigate：作用于指定标签页的导航控制。
//
// TabBack/TabForward/TabReload/TabNavigate 只经镜像面板工具栏调用（后退/前进/
// 刷新/地址栏前往，见 BrowserMirror.tsx 的 act()）——chrome-cli 的 goto/reload
// 动词走自己的 Playwright 连接直接操作，不经过这几个端点。这几个端点前端本来
// 就只在接管中才会调用（未接管时 act() 直接拦在前端，不发请求），是否放行由
// require_no_human_control 读会话级的接管状态判断（见 human_control.go），
// 不需要这里再单独标记一次"人工活跃"。
func TabBack(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	if id, ok := guardTab(w, r); ok {
		reply(w, tabHistory(id, -1))
	}
}
func TabForward(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	if id, ok := guardTab(w, r); ok {
		reply(w, tabHistory(id, +1))
	}
}
func TabReload(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	if id, ok := guardTab(w, r); ok {
		reply(w, tabReload(id))
	}
}
func TabActivate(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	if id, ok := guardTab(w, r); ok {
		reply(w, activateTab(id))
	}
}

// TabTouch 只刷新"最近使用"时间戳（冻结了顺带唤醒），不像 TabActivate 那样把
// 标签前置到 Chrome 界面、广播给镜像面板跟随——chrome-cli 的 click/fill/type/
// press/eval 这些不该在镜像面板里跳来跳去的动词用这个端点，见 hibernate.go。
//
// 可选 ?busy_ms=N：给这个标签续一个 N 毫秒的冻结豁免租约，供 `chrome wait`
// 这类可能超过闲置阈值的长阻塞操作用，见 markBusyUntil 注释。
func TabTouch(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	if id, ok := guardTab(w, r); ok {
		busyMs, _ := strconv.ParseInt(r.URL.Query().Get("busy_ms"), 10, 64)
		touchTab(id, busyMs)
		reply(w, nil)
	}
}

// TabNavigate 只经镜像面板地址栏调用（人工输入网址回车），见上面 TabBack 的注释——
// chrome-cli 的 goto 动词走自己的 Playwright 连接，不经过这个端点。
func TabNavigate(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	id, ok := guardTab(w, r)
	if !ok {
		return
	}
	url := readURL(r)
	if url == "home" {
		url = homeURL()
	}
	if url == "" {
		reply(w, nil)
		return
	}
	markFront(id)
	reply(w, tabNavigate(id, url))
}
