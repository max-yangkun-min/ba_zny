package main

import (
	"context"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"sync/atomic"
	"syscall"
	"time"
)

var (
	addr        = envOr("BROWSERD_ADDR", ":9223")
	idleTimeout = envDuration("BROWSERD_IDLE_TIMEOUT", 10*time.Minute)
	maxTabs     = envInt("BROWSERD_MAX_TABS", 5)
)

var (
	viewers  atomic.Int64
	lastBusy atomic.Int64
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

func idleReaperTick(now time.Time) {
	if viewers.Load() > 0 || !chromeMightBeRunning() {
		touchBusy()
		return
	}
	if hasActiveRecording() {
		touchBusy()
		return
	}
	if cdpClientCount() > 0 {
		touchBusy()
		return
	}
	if now.UnixMilli()-lastBusy.Load() > idleTimeout.Milliseconds() {
		log.Printf("空闲 %s 无人使用，回收 Chrome", idleTimeout)
		Shutdown()
	}
}

func recordShutdownHook() {
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGTERM, syscall.SIGINT)
	s := <-sig
	log.Printf("收到 %s，封盘进行中的录屏后退出", s)
	closeBrowserComponents("browserd 退出")
	os.Exit(0)
}

func main() {
	if err := requireManagedBrowser(); err != nil {
		log.Print(err)
		return
	}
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

	cleanRecordTmp()

	go idleReaper()
	go hibernateIdleTabs()
	go recordShutdownHook()
	go watchBrowserPolicy(context.Background())

	listener, err := browserListener(addr, os.Getenv("BROWSERD_SOCKET_PATH"))
	if err != nil {
		log.Fatal(err)
	}
	defer listener.Close()
	log.Printf("blade-browserd 监听 %s（CDP: %s）", listener.Addr(), CDPBase)
	// 非 loopback 请求（宿主代理/潜在的跨沙盒直连）一律要求 token，见 auth.go。
	token := loadOrCreateToken()
	handler := withBrowserPolicy(requireBrowserCapability(os.Getenv("BROWSERD_SOCKET_PATH"), token, withHomeConfig(mux, reloadHomeTabs)))
	if err := http.Serve(listener, requireAuth(token, handler)); err != nil {
		log.Fatal(err)
	}
}
