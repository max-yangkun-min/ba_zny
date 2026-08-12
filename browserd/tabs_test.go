package main

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// resetHumanActivity 清空人工活跃度登记，避免测试之间互相污染。
func resetHumanActivity(t *testing.T) {
	t.Helper()
	humanActivity.mu.Lock()
	humanActivity.lastSeen = map[string]time.Time{}
	humanActivity.mu.Unlock()
}

// newTabRequest 造一个带 {id} PathValue 的请求，CDPBase 指向不可达的假地址——
// 下游真正的 CDP 操作（tabReload/tabHistory/tabNavigate/closeTab）必然失败，
// 这里只关心 handler 在失败之前有没有先标记人工活跃。
func newTabRequest(t *testing.T, method, path, id, body string) *http.Request {
	t.Helper()
	var r *http.Request
	if body != "" {
		r = httptest.NewRequest(method, path, strings.NewReader(body))
	} else {
		r = httptest.NewRequest(method, path, nil)
	}
	r.SetPathValue("id", id)
	return r
}

// TestToolbarActionsMarkHumanActivity 复现了 Codex review 抓到的真实 bug：人工
// 活跃度判定（humanActivity）只在 screencast.go 的 WS 控制输入回环里刷新，覆盖
// 的是鼠标/键盘直接点在画面里的场景；但镜像面板工具栏的后退/前进/刷新/地址栏
// 前往/关闭标签这几个按钮走的是各自独立的 REST 端点（BrowserMirror.tsx 的
// act()/closeTab()），从不经过那条 WS 回环，于是人在工具栏上的操作不会让
// require_no_human_control 感知到，智能体可能在人刚点了"后退"之后立刻在同一个
// 标签上抢着操作。这几个端点在镜像面板里只服务人工操作（chrome-cli 的
// goto/reload/back/forward/close 动词走自己的 Playwright 连接，不经过这里），
// 所以应该在真正执行动作之前先标记一次人工活跃。
func TestToolbarActionsMarkHumanActivity(t *testing.T) {
	oldCDPBase := CDPBase
	t.Cleanup(func() { CDPBase = oldCDPBase })
	CDPBase = fakeCDPUnreachable(t)

	cases := []struct {
		name    string
		id      string
		handler func(http.ResponseWriter, *http.Request)
		req     func(t *testing.T, id string) *http.Request
	}{
		{
			name:    "TabBack",
			id:      "tab-back",
			handler: TabBack,
			req: func(t *testing.T, id string) *http.Request {
				return newTabRequest(t, http.MethodPost, "/tabs/"+id+"/back", id, "")
			},
		},
		{
			name:    "TabForward",
			id:      "tab-forward",
			handler: TabForward,
			req: func(t *testing.T, id string) *http.Request {
				return newTabRequest(t, http.MethodPost, "/tabs/"+id+"/forward", id, "")
			},
		},
		{
			name:    "TabReload",
			id:      "tab-reload",
			handler: TabReload,
			req: func(t *testing.T, id string) *http.Request {
				return newTabRequest(t, http.MethodPost, "/tabs/"+id+"/reload", id, "")
			},
		},
		{
			name:    "TabNavigate",
			id:      "tab-navigate",
			handler: TabNavigate,
			req: func(t *testing.T, id string) *http.Request {
				return newTabRequest(t, http.MethodPost, "/tabs/"+id+"/navigate", id,
					`{"url":"http://example.com"}`)
			},
		},
		{
			name:    "CloseTab",
			id:      "tab-close",
			handler: CloseTab,
			req: func(t *testing.T, id string) *http.Request {
				return newTabRequest(t, http.MethodDelete, "/tabs/"+id, id, "")
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resetHumanActivity(t)
			if humanActivity.active(tc.id) {
				t.Fatalf("测试开始前 %s 不该已经是人工活跃", tc.id)
			}

			rec := httptest.NewRecorder()
			tc.handler(rec, tc.req(t, tc.id))

			if !humanActivity.active(tc.id) {
				t.Fatalf("%s 调用后应该标记标签 %s 为人工活跃（不管下游 CDP 调用是否成功）", tc.name, tc.id)
			}
		})
	}
}

// TestToolbarNavigationRefreshesTabUsage 复现了 Codex review 抓到的真实 bug：
// TabBack/TabForward/TabReload 之前只标记 humanActivity（供 require_no_human_control
// 用），没有像 TabNavigate/activateTab 那样刷新 tabOwners.used（冻结节流吃的
// 时间戳）。镜像面板连接期间 markWatched 让 isWatched 豁免冻结，但那只是"正在
// 看不冻"；用户在工具栏上点了后退/前进/刷新，是最正经的一次"用过"信号，如果不
// 刷新 tabOwners.used，用户操作完随手关掉面板（isWatched 豁免立刻失效），下
// 一轮扫描会拿一个"面板刚连上时"那么老的旧时间戳去算，可能直接把刚用过的标签
// 冻结掉。CloseTab 不需要这个修复：标签关掉之后本身就不存在了，冻结节流无从
// 谈起；TabActivate 也不需要，activateTab 内部本来就会 tabOwners.touch。
func TestToolbarNavigationRefreshesTabUsage(t *testing.T) {
	oldCDPBase, oldOwnersFile, oldOwners := CDPBase, ownersFile, tabOwners
	t.Cleanup(func() { CDPBase, ownersFile, tabOwners = oldCDPBase, oldOwnersFile, oldOwners })
	CDPBase = fakeCDPUnreachable(t)
	ownersFile = filepath.Join(t.TempDir(), "owners.json")
	tabOwners = loadOwners()

	cases := []struct {
		name    string
		id      string
		handler func(http.ResponseWriter, *http.Request)
		req     func(t *testing.T, id string) *http.Request
	}{
		{
			name:    "TabBack",
			id:      "tab-back-usage",
			handler: TabBack,
			req: func(t *testing.T, id string) *http.Request {
				return newTabRequest(t, http.MethodPost, "/tabs/"+id+"/back", id, "")
			},
		},
		{
			name:    "TabForward",
			id:      "tab-forward-usage",
			handler: TabForward,
			req: func(t *testing.T, id string) *http.Request {
				return newTabRequest(t, http.MethodPost, "/tabs/"+id+"/forward", id, "")
			},
		},
		{
			name:    "TabReload",
			id:      "tab-reload-usage",
			handler: TabReload,
			req: func(t *testing.T, id string) *http.Request {
				return newTabRequest(t, http.MethodPost, "/tabs/"+id+"/reload", id, "")
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := tabOwners.lastUsed(tc.id); got != 0 {
				t.Fatalf("测试开始前 %s 不该已经有 lastUsed，got=%d", tc.id, got)
			}

			rec := httptest.NewRecorder()
			tc.handler(rec, tc.req(t, tc.id))

			if got := tabOwners.lastUsed(tc.id); got == 0 {
				t.Fatalf("%s 调用后应该刷新 tabOwners.used，否则面板一关就可能被立刻冻结", tc.name)
			}
		})
	}
}

// TestTabActivateDoesNotMarkHumanActivity 锁定一个刻意的例外：TabActivate 同时被
// chrome-cli 的 activate_tab_id（agent 侧）和镜像面板切标签（人侧）调用，不能像
// 上面几个端点一样标记人工活跃——标记了会把 agent 自己前置某个标签的动作误判成
// 人工干预，反而卡死 agent 对自己刚激活的标签的后续操作。见 tabs.go TabBack 注释。
func TestTabActivateDoesNotMarkHumanActivity(t *testing.T) {
	oldCDPBase := CDPBase
	t.Cleanup(func() { CDPBase = oldCDPBase })
	CDPBase = fakeCDPUnreachable(t)
	resetHumanActivity(t)

	id := "tab-activate"
	rec := httptest.NewRecorder()
	TabActivate(rec, newTabRequest(t, http.MethodPost, "/tabs/"+id+"/activate", id, ""))

	if humanActivity.active(id) {
		t.Fatalf("TabActivate 是 agent/人共用的端点，不该标记人工活跃，否则会误伤 agent 自己的后续操作")
	}
}

// TestGuardTabRefreshesTabUsageForAnyCaller 锁定收敛后的不变量：guardTab 放行
// 时统一 touchTab，不需要每个 handler 自己记得调——这是"标签相关端点漏记
// tabOwners.used 导致冻结节流对该入口形同虚设"这类问题（这次连着被 review 抓到
// 过好几次：WS 画面交互、工具栏按钮）的根治点。以后任何新增的标签相关端点，
// 只要走 guardTab 拿 id，就自动继承正确的行为，不用再逐个入口补。
func TestGuardTabRefreshesTabUsageForAnyCaller(t *testing.T) {
	oldOwnersFile, oldOwners := ownersFile, tabOwners
	t.Cleanup(func() { ownersFile, tabOwners = oldOwnersFile, oldOwners })
	ownersFile = filepath.Join(t.TempDir(), "owners.json")
	tabOwners = loadOwners()

	id := "tab-guard"
	if got := tabOwners.lastUsed(id); got != 0 {
		t.Fatalf("测试开始前不该已经有 lastUsed，got=%d", got)
	}

	rec := httptest.NewRecorder()
	req := newTabRequest(t, http.MethodGet, "/tabs/"+id, id, "")
	if _, ok := guardTab(rec, req); !ok {
		t.Fatal("guardTab 应该放行一个无主标签")
	}

	if got := tabOwners.lastUsed(id); got == 0 {
		t.Fatal("guardTab 放行后应该刷新 tabOwners.used，不管调用方是哪个 handler")
	}
}
