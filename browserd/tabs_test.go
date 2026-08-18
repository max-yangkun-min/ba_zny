package main

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

// newTabRequest 造一个带 {id} PathValue 的请求，CDPBase 指向不可达的假地址——
// 下游真正的 CDP 操作（tabReload/tabHistory/tabNavigate/closeTab）必然失败，
// 这里只关心 handler 在失败之前有没有先刷新 tabOwners.used。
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

// TestTabHumanActiveUsesTabOwnerNotQueryParam 复现实测踩到的真实 bug：chrome-cli
// 的 human_active_on() 默认走不带 ?session= 的全量视图查 /tabs（browserd_tabs()
// scoped=False），如果 humanActive 字段读的是查询参数 session（这时是空字符串），
// 会恒等于匿名桶的状态（false），导致用户点了接管、agent 却完全感知不到、继续
// 操作浏览器——互斥形同虚设。必须读标签自己的归属会话（tabOwners.ownerOf），
// 不管调用方是不是带了 ?session=，结果都要一致。
func TestTabHumanActiveUsesTabOwnerNotQueryParam(t *testing.T) {
	oldOwnersFile, oldOwners := ownersFile, tabOwners
	t.Cleanup(func() { ownersFile, tabOwners = oldOwnersFile, oldOwners })
	ownersFile = filepath.Join(t.TempDir(), "owners.json")
	tabOwners = loadOwners()
	resetManualControl(t)

	tabOwners.claim("tab-a", "sess-a")
	tabOwners.claim("tab-b", "sess-b")
	manualControl.start("sess-a", "ctrl-1")

	if !tabHumanActive("tab-a") {
		t.Fatal("sess-a 已接管，tab-a（归属 sess-a）应该判定为人工驾驶中——这正是 " +
			"chrome-cli 不带 ?session= 查询时依赖的路径，之前恒为 false")
	}
	if tabHumanActive("tab-b") {
		t.Fatal("sess-b 没有被接管，tab-b（归属 sess-b）不该判定为人工驾驶中")
	}
	if tabHumanActive("tab-unowned") {
		t.Fatal("无主标签不该判定为人工驾驶中")
	}
}
