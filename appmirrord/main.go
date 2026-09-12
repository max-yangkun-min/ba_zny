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
	"os/signal"
	"syscall"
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

// handleGracefulShutdown 收到 SIGTERM/SIGINT 时，先让 actor 同步杀掉所有
// session 当前持有的目标/Xvnc/websockify 进程组，再退出进程。appmirrord
// 二进制升级时，宿主机侧只是把这个进程本身杀掉、换上新二进制重新起（见
// host 侧 _docker_appmirrord.py）——新起的进程完全不知道旧 actor 管过哪些
// 子进程，这些子进程各自 Setpgid 独立成组，不会因为appmirrord 自己被杀就
// 跟着退出，会变成孤儿一直占着 display/端口，下次 launch 在同一个 display
// 上撞车（Codex review 指出）。
//
// SIGKILL（-9）没法被捕获处理，这条清理逻辑必须靠能被捕获的信号触发——
// host 侧的重启命令要同步换成先发 SIGTERM 等一段时间，真的卡住了再兜底
// SIGKILL，不能再像以前一样直接 -9。
func handleGracefulShutdown() {
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	<-sigCh
	log.Printf("收到退出信号，收拾所有 session 持有的子进程后退出")
	done := make(chan struct{})
	globalActor.inbox <- shutdownMsg{done: done}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		log.Printf("优雅关闭超时（2s），直接退出，可能留下孤儿子进程")
	}
	os.Exit(0)
}

func main() {
	max, base, wsBase := maxConcurrentTargets(), displayNumBase(), websockifyPortBase()
	if err := validatePoolPortRanges(max, base, wsBase, addr); err != nil {
		log.Fatalf("端口池配置无效: %v", err)
	}
	pool := newSlotPool(max, base, wsBase)
	globalActor = newDaemonActor(pool)
	go globalActor.run()

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", handleHealth)
	mux.HandleFunc("POST /internal/launch", handleLaunch)
	mux.HandleFunc("GET /internal/status", handleStatus)
	mux.HandleFunc("GET /stream", handleStream)
	mux.HandleFunc("POST "+registerSessionTokenPath, handleRegisterSessionToken)

	go idleReaper()
	go handleGracefulShutdown()

	log.Printf("blade-appmirrord 监听 %s（app root: %s，并发目标上限: %d）", addr, appRoot, pool.max)
	// 非 loopback 请求一律要求 token，边界与 browserd 一致（见 auth.go）：appmirrord
	// 与 browserd 的 Chrome 同处一个沙盒容器网络命名空间，镜像页面里的不可信网页
	// 同样能摸到这个 loopback 端口。
	if err := http.ListenAndServe(addr, requireAuth(globalToken, mux)); err != nil {
		log.Fatal(err)
	}
}

func handleHealth(w http.ResponseWriter, r *http.Request) {
	// boot_id 供宿主侧判断"这次探活到的是不是同一个 appmirrord 实例"（见
	// auth.go bootID 头注释）——变了就知道进程重启过，自己缓存的 per-session
	// token 已经失效，需要重新注册。
	writeJSON(w, http.StatusOK, map[string]any{"data": map[string]any{
		"ok":                true,
		"boot_id":           bootID,
		"token_fingerprint": globalTokenFingerprint(),
	}})
}
