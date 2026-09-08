// blade-browserd：沙盒内的浏览器镜像服务。
//
// 由后端在创建沙盒时注入并启动（与 blade CLI 同机制）。职责：
//   - 管理沙盒内 headless Chrome 的生命周期（拉起/附着/空闲回收）；
//   - 把 Chrome 画面经 CDP screencast 以 WebSocket 帧流提供给后端代理（进而到前端面板）；
//   - 接收前端的鼠标/键盘/滚动输入并注入页面。
//
// 镜像管线（背压/自适应码率/视口自愈/输入映射）移植自 Roam(ttmux) backend/browser，
// 设计不变量见该项目 docs/development/browser-mirror.md，改动前必读。
//
// 接口（默认监听 :9223；会话级鉴权由后端代理负责，browserd 自身对非 loopback
// 来源强制 token 校验以阻断同 bridge 网络的跨沙盒直连，见 auth.go）：
//
// 标签页按会话分组（?session= 维度，见 sessions.go）：列表/操作/镜像流按会话过滤
// 与守卫，多个会话共用一台 Chrome（登录态按用户共享）但互不相见、互不相踩。
//
//	GET    /health                  Chrome 存活状态 + 最近错误
//	GET    /tabs?session=           列标签页（带 session 只列该会话的；不带列全部并附归属）
//	POST   /tabs?session=           新建标签页 {"url": "..."}，登记归属
//	POST   /tabs/{id}/claim?session=  把已存在标签页登记给会话（chrome CLI 自建 page 用）
//	DELETE /tabs/{id}?session=      关闭标签页
//	POST   /tabs/{id}/activate      前置标签页（以下 tab 操作均可带 ?session= 做归属守卫）
//	POST   /tabs/{id}/reload        刷新
//	POST   /tabs/{id}/back|forward  历史前进后退
//	POST   /tabs/{id}/navigate      导航 {"url": "..."}
//	GET    /stream?target=&session=&control=&auto=&q=  镜像 WebSocket（协议见 screencast.go）
//	POST   /record/start?session=   开始录屏 {"path": "<绝对路径>", "target": "<id>"}（见 record.go）
//	POST   /record/stop?session=    结束录屏，返回文件路径与大小
//	GET    /record?session=         录屏状态
//	POST   /manual-control/start?session=&controller=  标记会话进入人工驾驶状态（前端接管按钮点击时调用，见 human_control.go）
//	POST   /manual-control/stop?session=&controller=   标记会话结束人工驾驶状态（退出接管 / 用户发新消息时调用）
//	GET    /manual-control/status?session= 查询会话是否处于人工驾驶（chrome-cli 无标签可查时用，如 chrome new）
//	/cdp/*                          Chrome DevTools(F12) 反向代理
package main

import (
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"sync/atomic"
	"syscall"
	"time"
)

// 环境变量配置（沙盒内由后端注入，均有默认值）
var (
	addr        = envOr("BROWSERD_ADDR", ":9223")
	idleTimeout = envDuration("BROWSERD_IDLE_TIMEOUT", 10*time.Minute) // 0 = 不回收
	maxTabs     = envInt("BROWSERD_MAX_TABS", 5)                       // 每会话标签上限（超限自动关最老的，防标签堆积卡顿；全局兜底见 sessions.go maxTabsTotal）
)

// 活跃度追踪：viewers = 当前镜像观看端数；lastBusy = 最近一次「有人在用」的时刻。
// 空闲回收据此判断（另加 CDP 外部客户端探测，见 idleReaper）。
var (
	viewers  atomic.Int64
	lastBusy atomic.Int64 // UnixMilli
)

func touchBusy() { lastBusy.Store(time.Now().UnixMilli()) }

func envDuration(k string, d time.Duration) time.Duration {
	if v := os.Getenv(k); v != "" {
		if p, err := time.ParseDuration(v); err == nil {
			return p
		}
	}
	return d
}

func envInt(k string, d int) int {
	if v := os.Getenv(k); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return d
}

// idleReaper 空闲回收：无观看端、无外部 CDP 客户端（LLM 的 playwright 等）持续超时后，
// 回收 browserd 管理的 Chrome（包括重启后遗留的进程），释放内存。
// 下次任何请求经 ensureChrome 秒级拉回。
func idleReaper() {
	if idleTimeout <= 0 {
		return
	}
	t := time.NewTicker(30 * time.Second)
	defer t.Stop()
	for now := range t.C {
		idleReaperTick(now)
	}
}

// idleReaperTick 单轮检查，方便不等待真实空闲超时就验证恢复与豁免行为。
func idleReaperTick(now time.Time) {
	if viewers.Load() > 0 || !chromeMightBeRunning() {
		touchBusy()
		return
	}
	// 录制中不回收：录制每收帧都 touchBusy()，但页面静止时收不到帧，光靠
	// lastBusy 挡不住 → 会把正在录的 Chrome 杀掉。录制自身的空闲/时长上限
	// 负责结束它，这里只负责别打断。
	if hasActiveRecording() {
		touchBusy()
		return
	}
	// LLM 的 playwright/chrome-cli 附着在 CDP 上时不回收——通过内核 TCP 表探测
	// 9222 端口的既存连接（browserd 自己的连接都是短命的，viewers=0 时基本没有）。
	if cdpClientCount() > 0 {
		touchBusy()
		return
	}
	if now.UnixMilli()-lastBusy.Load() > idleTimeout.Milliseconds() {
		log.Printf("空闲 %s 无人使用，回收 Chrome", idleTimeout)
		Shutdown()
	}
}

// recordShutdownHook 在 browserd 被优雅终止（SIGTERM/SIGINT）时先封盘所有录制，
// 再退出——否则已经录到的帧随临时目录一起消失，智能体拿不到任何文件。
// SIGKILL 拦不住，那种情况下最终文件从未创建，不会留下半截坏文件。
func recordShutdownHook() {
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGTERM, syscall.SIGINT)
	s := <-sig
	log.Printf("收到 %s，封盘进行中的录屏后退出", s)
	stopAllRecordings("browserd 退出")
	os.Exit(0)
}

func main() {
	touchBusy()
	makeSubreaper()
	go reapChildren()

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", Health)
	mux.HandleFunc("GET /tabs", Tabs)
	mux.HandleFunc("POST /tabs", NewTab)
	mux.HandleFunc("POST /tabs/creation-lease", TabCreationLease)
	mux.HandleFunc("GET /cdp-clients/heartbeat", CDPClientHeartbeat)
	mux.HandleFunc("DELETE /tabs/{id}", CloseTab)
	mux.HandleFunc("POST /tabs/{id}/claim", ClaimTab)
	mux.HandleFunc("POST /tabs/{id}/activate", TabActivate)
	mux.HandleFunc("POST /tabs/{id}/touch", TabTouch)
	mux.HandleFunc("POST /tabs/{id}/reload", TabReload)
	mux.HandleFunc("POST /tabs/{id}/back", TabBack)
	mux.HandleFunc("POST /tabs/{id}/forward", TabForward)
	mux.HandleFunc("POST /tabs/{id}/navigate", TabNavigate)
	mux.HandleFunc("GET /stream", StreamHandler)
	mux.HandleFunc("GET /viewer", Viewer)
	mux.HandleFunc("GET /home", Home)
	mux.HandleFunc("POST /record/start", RecordStart)
	mux.HandleFunc("POST /record/stop", RecordStop)
	mux.HandleFunc("GET /record", RecordStatus)
	mux.HandleFunc("POST /manual-control/start", ManualControlStart)
	mux.HandleFunc("POST /manual-control/stop", ManualControlStop)
	mux.HandleFunc("GET /manual-control/status", ManualControlStatus)
	mux.HandleFunc("POST /shutdown", ShutdownHandler)
	mux.HandleFunc("/cdp/", DevToolsProxy)

	cleanRecordTmp() // 上次被杀时留下的录屏中间文件，没人会再用

	go idleReaper()
	go hibernateIdleTabs()
	go recordShutdownHook()

	log.Printf("blade-browserd 监听 %s（CDP: %s）", addr, CDPBase)
	// 非 loopback 请求（宿主代理/潜在的跨沙盒直连）一律要求 token，见 auth.go。
	if err := http.ListenAndServe(addr, requireAuth(loadOrCreateToken(), mux)); err != nil {
		log.Fatal(err)
	}
}
