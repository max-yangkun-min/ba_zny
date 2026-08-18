// blade-appmirrord：沙盒内的通用 GUI 软件镜像服务。
//
// 跟 browserd 平级，但服务的不是 Chrome 而是任意可执行文件：懒启动一块 Xvnc
// 虚拟显示器，把目标应用拉起来渲染进去。跟具体软件完全解耦，不写任何应用专属
// 分支逻辑（见 docs/specs/260721-generic-gui-app-mirror/analysis.html）。
//
// appmirrord 不对外发布公开接口：/internal/launch、/internal/status 只服务
// 同机 computer CLI 一个调用方（见 cmd/computer），不写成给 Solution 代码或
// 任何 Python 层直接调用的 REST 契约——这是 v1.6 对早期草稿的修正，理由见
// design.md 第 3-4 节。画面推流（Xvnc→websockify→noVNC）与人工围观是另一条
// 独立链路（WP1 既有范围），不在这个增量里。
package main

import (
	"log"
	"net/http"
	"os"
	"sync/atomic"
	"time"
)

// 环境变量配置（沙盒内由后端注入，均有默认值）
var (
	addr        = envOr("APPMIRRORD_ADDR", ":9224")
	idleTimeout = envDuration("APPMIRRORD_IDLE_TIMEOUT", 10*time.Minute) // 0 = 不回收
	appRoot     = envOr("APPMIRRORD_APP_ROOT", "/opt/apps")              // exec 必须落在这个目录内，见 app.go validateExec
)

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func envDuration(k string, d time.Duration) time.Duration {
	if v := os.Getenv(k); v != "" {
		if p, err := time.ParseDuration(v); err == nil {
			return p
		}
	}
	return d
}

// 最近一次被 launch/status 调用或 /stream 转发过帧的时刻，供 idleReaper 判断空闲。
// /stream 的每一帧转发都会 touchBusy（见 stream.go pumpWS）——人在「电脑镜像」
// 面板里围观/操作产生的是持续的 WS 流量，不是 launch/status 调用，如果不算进
// "忙"，一段没人调用 computer CLI 但确实有人正盯着画面操作的时间超过
// idleTimeout，会被当成空闲直接回收掉，用户操作到一半画面突然消失（真实复现
// 过）。
//
// 仍然存在的已知限制（如实记录，不假装解决）：computer CLI 的交互动词
// （click/type/...）是直连 X11 display 执行的，不经过 appmirrord 转发（见
// design.md 第 1 节的架构选型），所以这条路径依然只能靠 launch/status 调用
// 触碰。agent 通过 computer 系列命令做密集操作、但没人开着 /stream 围观、也没
// 重新 launch/status 的时间里，空闲判断依然会偏保守地把它当空闲。真实碰到
// 误回收再按需收紧（比如交互动词也顺带 touch 一下），不预先设计。
var lastBusy atomic.Int64 // UnixMilli

func touchBusy() { lastBusy.Store(time.Now().UnixMilli()) }

// idleReaper 空闲回收：超时无 launch/status 调用后，回收本进程拉起的 Xvnc 与目标
// 应用进程。下次 launch 秒级拉回（照抄 browserd 的 idleReaper 模式，见 design.md 第 7 节）。
func idleReaper() {
	if idleTimeout <= 0 {
		return
	}
	t := time.NewTicker(30 * time.Second)
	defer t.Stop()
	for range t.C {
		if !targetRunning() {
			continue
		}
		if time.Now().UnixMilli()-lastBusy.Load() > idleTimeout.Milliseconds() {
			log.Printf("空闲 %s 无 launch/status 调用，回收虚拟屏幕与目标应用", idleTimeout)
			shutdownTarget()
		}
	}
}

func main() {
	touchBusy()

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", handleHealth)
	mux.HandleFunc("POST /internal/launch", handleLaunch)
	mux.HandleFunc("GET /internal/status", handleStatus)
	mux.HandleFunc("GET /stream", handleStream)

	go idleReaper()

	log.Printf("blade-appmirrord 监听 %s（app root: %s）", addr, appRoot)
	// 非 loopback 请求一律要求 token，边界与 browserd 一致（见 auth.go）：appmirrord
	// 与 browserd 的 Chrome 同处一个沙盒容器网络命名空间，镜像页面里的不可信网页
	// 同样能摸到这个 loopback 端口。
	if err := http.ListenAndServe(addr, requireAuth(loadOrCreateToken(), mux)); err != nil {
		log.Fatal(err)
	}
}

func handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"data": map[string]any{"ok": true}})
}
