// tabs.go：标签页管理与健康检查的 REST 接口。移植自 Roam(ttmux) backend/browser/tabs.go，
// gin 换成标准库。响应结构保持 {"data": ...} / {"error": {"message": ...}}，
// 前端 BrowserView 移植时零适配。
package main

import (
	"encoding/json"
	"net/http"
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

// reply 统一收口：err 非空 → 502，否则 200 ok。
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
		_ = ensureChrome()
	}
	statusMu.Lock()
	e, pw, pu := lastErr, profileWarn, profileUsed
	statusMu.Unlock()
	// recording=有录屏在进行。chrome-cli 据此判断"有人在看"：录屏录的是前台标签
	// （见 record.go），所以录制期间每个动词都要把它操作的标签前置，即使没人打开
	// 镜像面板。
	//
	// **带 ?session= 时只报该会话自己的录制状态**（与 /tabs 的会话隔离视图一致）：
	// 报全局的话，A 在录屏会让 B 的每条命令也去 activate，把全局前台抢到 B 的页面上，
	// 而 A 的录制跟的正是全局前台 → A 的录屏里混进 B 的无关页面。
	// 不带 session 保持全量视图（调试用）。
	recording := hasActiveRecording()
	if session := r.URL.Query().Get("session"); session != "" {
		recording = sessionHasActiveRecording(session)
	}
	writeData(w, map[string]any{
		"alive": alive(), "cdp": CDPBase, "viewers": viewers.Load(), "error": e,
		"recording": recording,
		// WP4 登录态持久化：profile=Chrome 实际在用的 user-data-dir；
		// profile_warning=持久目录回退临时目录的粘性警告（空=正常）
		"profile": pu, "profile_warning": pw,
	})
}

// Tabs 列出 page 标签页。带 ?session= 时只列归属该会话的（会话隔离视图），
// 不带时列全部并附带归属信息（chrome CLI 判无主/收养用）。
func Tabs(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	if err := ensureChrome(); err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	session := r.URL.Query().Get("session")
	pages := sessionPages(session)
	out := make([]map[string]any, 0, len(pages))
	for _, t := range pages {
		item := map[string]any{"id": t.ID, "title": t.Title, "url": t.URL}
		// lastUsed（最近使用时刻，UnixMilli）：chrome-cli 在"当前 tab"指针失效时
		// 用它挑 MRU 兜底，避免回退到最老 tab（把"搜杭州"读成最先打开的西安）。
		item["lastUsed"] = tabOwners.lastUsed(t.ID)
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

// guardTab 校验 tab 归属：请求带 ?session= 且 tab 已归属其他会话 → 403。
// 返回 tab id 与是否放行。无主 tab 放行（面板/CLI 后续可收养）。
func guardTab(w http.ResponseWriter, r *http.Request) (string, bool) {
	id := r.PathValue("id")
	session := r.URL.Query().Get("session")
	if session != "" {
		if owner := tabOwners.ownerOf(id); owner != "" && owner != session {
			writeErr(w, http.StatusForbidden, "该标签页归属其他会话")
			return id, false
		}
	}
	return id, true
}

// NewTab 新建一个标签页（body 可选 {"url": "..."}；?session= 登记归属并按会话执行上限）。
func NewTab(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	if err := ensureChrome(); err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	url := readURL(r)
	if url == "" || url == "about:blank" {
		url = homeURL() // 新标签默认开导航主页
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
// 已归属其他会话时 403；登记后按会话执行上限。
func ClaimTab(w http.ResponseWriter, r *http.Request) {
	touchBusy()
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

// CloseTab 关闭指定标签页。
func CloseTab(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	id, ok := guardTab(w, r)
	if !ok {
		return
	}
	reply(w, closeTab(id))
}

// TabBack / TabForward / TabReload / TabActivate / TabNavigate：作用于指定标签页的导航控制。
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

func TabNavigate(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	id, ok := guardTab(w, r)
	if !ok {
		return
	}
	url := readURL(r)
	// "home" 哨兵：前端主页按钮不知道 browserd 内部端口，由此处展开成导航主页地址
	if url == "home" {
		url = homeURL()
	}
	if url == "" {
		reply(w, nil)
		return
	}
	tabOwners.touch(id) // 导航即"最近使用"
	markFront(id)       // 导航即前置，watcher 据此广播让面板跟到该标签
	reply(w, tabNavigate(id, url))
}
