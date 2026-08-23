// blade-appmirrord：沙盒内的通用 GUI 软件镜像服务。
//
// 跟 browserd 平级，但服务的不是 Chrome 而是任意可执行文件：懒启动一块 Xvnc
// 虚拟显示器，把目标应用拉起来渲染进去。跟具体软件完全解耦，不写任何应用专属
// 分支逻辑（见 docs/specs/260721-generic-gui-app-mirror/analysis.html）。
//
// appmirrord 不对外发布公开接口：/internal/launch、/internal/status 只服务
// 同机 computer CLI 一个调用方（见 cmd/computer），不写成给 Solution 代码或
// 任何 Python 层直接调用的 REST 契约。画面推流（Xvnc→websockify→noVNC）与
// 人工围观是另一条独立链路。
//
// 核心状态由单个 actor goroutine（见 actor.go）持有，按 session_id 隔离，
// 支持同一用户的多个并发会话各自独立跑一个目标（多窗口），不再是全局单
// 目标假设。
package main

import (
	"log"
	"net/http"
	"os"
	"time"
)

// 环境变量配置（沙盒内由后端注入，均有默认值）
var (
	addr        = envOr("APPMIRRORD_ADDR", ":9224")
	idleTimeout = envDuration("APPMIRRORD_IDLE_TIMEOUT", 10*time.Minute) // 0 = 不回收
	appRoot     = envOr("APPMIRRORD_APP_ROOT", "/opt/apps")              // exec 必须落在这个目录内，见 app.go validateExec
)

var globalActor *daemonActor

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

// idleReaper 每 30s 给 actor 发一次 tick，由 actor 按 session 各自的活跃
// 时间戳判断要不要回收——真正的回收逻辑在 actor.go 的 reapIdle，这里只是
// 定时器。
func idleReaper() {
	if idleTimeout <= 0 {
		return
	}
	t := time.NewTicker(30 * time.Second)
	defer t.Stop()
	for now := range t.C {
		globalActor.inbox <- idleTickMsg{now: now}
	}
}

func main() {
	pool := newSlotPool(maxConcurrentTargets(), displayNumBase(), websockifyPortBase())
	globalActor = newDaemonActor(pool)
	go globalActor.run()

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", handleHealth)
	mux.HandleFunc("POST /internal/launch", handleLaunch)
	mux.HandleFunc("GET /internal/status", handleStatus)
	mux.HandleFunc("GET /stream", handleStream)

	go idleReaper()

	log.Printf("blade-appmirrord 监听 %s（app root: %s，并发目标上限: %d）", addr, appRoot, pool.max)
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
