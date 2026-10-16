package main

import (
	"encoding/json"
	"log"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"time"
)

var hibernateIdleTimeout = envDuration("BROWSERD_HIBERNATE_IDLE_TIMEOUT", 2*time.Minute)

var frozenTabsFile = envOr("BROWSERD_FROZEN_TABS_FILE", "/tmp/blade-browserd-frozen-tabs.json")

var (
	watchedMu      sync.Mutex
	watchedTargets = map[string]int{}

	frozenMu   sync.Mutex
	frozenTabs = loadFrozenTabs()

	busyMu      sync.Mutex
	busyUntilMs = map[string]int64{}

	ourCDPConns atomic.Int64

	daemonHeartbeats atomic.Int64
)

// CDPClientHeartbeat 供 chrome-cli 的 daemon 进程调用：daemon 第一次要连
// browserd 管的共享 Chrome 时开一条长连接挂在这里，此后 daemon 活着的整个
// 生命周期里这个请求都不会返回。这条连接会被 cdpClientCount() 数进去、但不
// 属于 ourCDPConns（那个只认 browserd 自己拉的连接）——如果不单独记账，只要
// chrome-cli daemon 还连着（哪怕它已经空闲很久没收到新命令），hibernateTick
// 就会把它误判成"有账不上的外部 CDP 客户端"，整轮跳过，冻结节流在正常
// agent 使用场景下形同虚设。
//
// 这里之前是一套基于 TTL 的"租约"机制（session 上报一个空闲阈值，browserd
// 按时间猜测这条连接还活不活着）——PR review 来回改了 5 轮，每轮都在收窄
// 或修正"猜错"的窗口（基准值、跨进程环境不同步、连接已断开还续约、进程被
// os._exit(1)/OOM 硬杀导致来不及续约、连去了别的 Chrome 实例还照样续约），
// 但结构上永远消不掉这类窗口：时间租约本质是"数字对数字"的猜测，不管猜多准，
// 到期前连接可能已经没了、到期后连接可能还在，这两种错配都会让 hibernateTick
// 的整轮跳过判断失真。daemon 不管以什么方式死（正常空闲退出、被看门狗
// os._exit(1)、被 OOM killer 杀掉），操作系统都会关掉它持有的全部文件描述符，
// 这条连接会被动断开，r.Context().Done() 立刻收到通知——用「持有一条连接」
// 替代「猜一个时长」，直接拿连接状态本身当信号，不再需要猜，也就没有"猜错"
// 这个问题存在的空间了。
func CDPClientHeartbeat(w http.ResponseWriter, r *http.Request) {
	session := r.URL.Query().Get("session")
	if session == "" {
		writeErr(w, http.StatusBadRequest, "缺少 session 参数")
		return
	}
	touchBusy()
	daemonHeartbeats.Add(1)
	defer daemonHeartbeats.Add(-1)
	w.WriteHeader(http.StatusOK)
	if f, ok := w.(http.Flusher); ok {
		f.Flush()
	}
	<-r.Context().Done()
}

func trackCDPConn() (release func()) {
	ourCDPConns.Add(1)
	return func() { ourCDPConns.Add(-1) }
}

func loadFrozenTabs() map[string]bool {
	m := map[string]bool{}
	if b, err := os.ReadFile(frozenTabsFile); err == nil {
		_ = json.Unmarshal(b, &m)
	}
	return m
}

func saveFrozenTabsLocked() {
	b, err := json.Marshal(frozenTabs)
	if err != nil {
		return
	}
	_ = os.WriteFile(frozenTabsFile, b, 0o644)
}

func markBusyUntil(id string, untilMs int64) {
	if id == "" {
		return
	}
	busyMu.Lock()
	busyUntilMs[id] = untilMs
	busyMu.Unlock()
}

func isBusy(id string, now time.Time) bool {
	busyMu.Lock()
	defer busyMu.Unlock()
	return now.UnixMilli() < busyUntilMs[id]
}

func markWatched(id string) {
	if id == "" {
		return
	}
	watchedMu.Lock()
	watchedTargets[id]++
	watchedMu.Unlock()
}

func unmarkWatched(id string) {
	if id == "" {
		return
	}
	watchedMu.Lock()
	if watchedTargets[id] > 0 {
		watchedTargets[id]--
		if watchedTargets[id] == 0 {
			delete(watchedTargets, id)
		}
	}
	watchedMu.Unlock()
}

func isWatched(id string) bool {
	watchedMu.Lock()
	defer watchedMu.Unlock()
	return watchedTargets[id] > 0
}

func isFrozen(id string) bool {
	frozenMu.Lock()
	defer frozenMu.Unlock()
	return frozenTabs[id]
}

func setFrozen(id string, v bool) {
	frozenMu.Lock()
	if v {
		frozenTabs[id] = true
	} else {
		delete(frozenTabs, id)
	}
	saveFrozenTabsLocked()
	frozenMu.Unlock()
}

func freezeTab(id string) error {
	err := withTab(id, func(c *cdp) error {
		_, err := c.call("Page.setWebLifecycleState", map[string]any{"state": "frozen"})
		return err
	})
	if err == nil {
		setFrozen(id, true)
	}
	return err
}

func wakeTab(id string) error {
	err := withTab(id, func(c *cdp) error {
		_, err := c.call("Page.setWebLifecycleState", map[string]any{"state": "active"})
		return err
	})
	if err == nil {
		setFrozen(id, false)
	}
	return err
}

func touchTab(id string, busyMs int64) {
	tabOwners.touch(id)
	if busyMs > 0 {
		markBusyUntil(id, time.Now().UnixMilli()+busyMs)
	}
	if isFrozen(id) {
		_ = wakeTab(id)
	}
}

func shouldHibernate(owner string, id string, lastUsed int64, now time.Time, recording bool) bool {
	if owner == "" {
		return false
	}
	if isWatched(id) {
		return false
	}
	if isBusy(id, now) {
		return false
	}
	if recording {
		return false
	}
	if lastUsed == 0 {
		return false
	}
	return now.UnixMilli()-lastUsed > hibernateIdleTimeout.Milliseconds()
}

func hibernateIdleTabs() {
	if hibernateIdleTimeout <= 0 {
		return
	}
	t := time.NewTicker(30 * time.Second)
	defer t.Stop()
	for range t.C {
		if !alive() {
			continue
		}
		hibernateTick(time.Now())
	}
}

func hibernateTick(now time.Time) {
	if int64(cdpClientCount()) > ourCDPConns.Load()+daemonHeartbeats.Load() {
		return
	}
	recording := hasActiveRecording()
	pages, ok := listPagesOK()
	if !ok {
		return
	}
	live := make(map[string]bool, len(pages))
	for _, p := range pages {
		live[p.ID] = true
		if isFrozen(p.ID) {
			continue
		}
		owner := tabOwners.ownerOf(p.ID)
		if !shouldHibernate(owner, p.ID, tabOwners.lastUsed(p.ID), now, recording) {
			continue
		}
		if freezeTab(p.ID) != nil {
			continue
		}
		if shouldHibernate(owner, p.ID, tabOwners.lastUsed(p.ID), now, recording) {
			log.Printf("标签闲置超过 %s，冻结节流 session=%s tab=%s", hibernateIdleTimeout, owner, p.ID)
		} else {
			_ = wakeTab(p.ID)
		}
	}
	frozenMu.Lock()
	changed := false
	for id := range frozenTabs {
		if !live[id] {
			delete(frozenTabs, id)
			changed = true
		}
	}
	if changed {
		saveFrozenTabsLocked()
	}
	frozenMu.Unlock()
	busyMu.Lock()
	for id, until := range busyUntilMs {
		if !live[id] || now.UnixMilli() >= until {
			delete(busyUntilMs, id)
		}
	}
	busyMu.Unlock()
}
