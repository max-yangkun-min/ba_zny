// hibernate.go：标签页闲置节流。CDP 没有原生对应 chrome.tabs.discard() 的命令
// （那只存在于扩展的 chrome.tabs API），能拿到的最接近能力是实验性的
// Page.setWebLifecycleState('frozen')——暂停这个标签的 JS 执行/定时器，DOM 和
// 页面状态仍留在内存里，唤醒（切回 'active'）是瞬间的，不用重新加载也不丢状态。
// 换句话说：省 CPU，不释放全部内存；跟真·discard（导航到 about:blank 那种）
// 比，代价小很多，唤醒体验也好很多。
//
// 什么算"用过"：tabOwners.used[id]（沿用既有的 LRU 时间戳，见 sessions.go）。
// 但它原本只在 navigate/activate/被镜像观看时刷新——chrome-cli 的 click/fill/
// type/press/eval 这几个动词不落地 activate_page()，不会刷新它。如果冻结逻辑
// 直接吃 tabOwners.used，会把"人在点 A 标签、智能体正在操作 B 标签"里的 B 误判
// 成闲置：智能体在 B 上一连串 click/eval，中间任何一步都可能因为 used[B] 没刷新
// 而被冻结冻住。修法是 /tabs/{id}/touch 端点，chrome-cli 的 require_no_human_control
// （8 个变更动词的统一前置检查点）额外调它一下，刷新 used 并顺带唤醒。
//
// frozenTabs 落盘持久化（跟 sessions.go 的 tabOwners 同一个理由）：browserd
// 自己被重启（self-heal/手动重启）不代表它管的 Chrome 也重启了——Chrome 可能
// 是孤儿继续存活（见 findOrphanedChromePid），之前被冻结的标签在 Chrome 那边
// 仍然是 frozen 状态。只在内存里记账的话，新进程一启动 frozenTabs 就是空的，
// isFrozen 会误判成"没冻结"，touchTab 就会跳过本该发的唤醒命令，标签永久卡在
// 冻结态。不能反过来靠"每次 touch 都无条件发唤醒命令"兜底——那样会给镜像面板
// 建连（screencast.go 每次连接都 touch 一次）和 chrome-cli 每个变更动词都加一次
// 同步 CDP 往返，拖慢这两条热路径（实测已经在单测里复现过：假 CDP 场景下会顶到
// withTab 内部的超时，把镜像首帧拖慢好几秒）。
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
	watchedTargets = map[string]int{} // targetID -> 当前活跃的 /stream 观看连接数（引用计数）

	frozenMu   sync.Mutex
	frozenTabs = loadFrozenTabs() // targetID -> 是否已冻结，避免重复发 CDP 命令；落盘见文件顶部注释

	busyMu      sync.Mutex
	busyUntilMs = map[string]int64{} // targetID -> 租约到期的 UnixMilli，到期前不冻结

	// ourCDPConns：browserd 自己当前持有的 CDP WebSocket 连接数（withTab 的临时
	// 连接、StreamHandler 给镜像面板占的长连接、record.go 录屏占的长连接、浏览器
	// 级 CDP 的认证同步连接，见各自 trackCDPConn 调用点）。cdpClientCount() 数的
	// 是端口上全部已建立 TCP 连接，分不清是谁的——不减掉这部分，只要镜像面板
	// 开着、或者 browserd 自己在做点什么，hibernateTick 就会把整轮跳过，正常
	// agent 使用场景下冻结节流基本不会触发，形同虚设。
	ourCDPConns atomic.Int64

	cdpClientLeaseMu    sync.Mutex
	cdpClientLeaseUntil = map[string]int64{} // session -> 租约到期的 UnixMilli
)

// cdpClientLeaseTTL：chrome-cli 的 daemon 进程会话内复用同一条 Playwright CDP
// 连接（空闲 300s 才退出），这条连接会被 cdpClientCount() 数进去、但不属于
// ourCDPConns（那个只认 browserd 自己拉的连接）——如果不单独记账，只要 chrome-cli
// daemon 还连着（哪怕它已经空闲很久没收到新命令），hibernateTick 就会把它误判成
// "有账不上的外部 CDP 客户端"，整轮跳过，冻结节流在正常 agent 使用场景下形同
// 虚设（chrome-cli 的每条变更动词其实已经在经 /tabs/{id}/touch 老老实实报告
// 活跃，不是真的"账不上"）。设 60s（覆盖 hibernateTick 的 30s 扫描间隔两轮），
// 每条命令都续约（见 chrome-cli mark_cdp_client_lease）：daemon 真的空闲下来、
// 命令不再进来时，租约会在一两轮扫描内自然过期，届时该冻结的还是照常冻结，
// 不会永久豁免。
const cdpClientLeaseTTL = 60 * time.Second

// markCDPClientLease 供 /cdp-clients/lease 调用：session 声明自己持有一条正被
// 正常追踪的外部 CDP 连接（目前特指 chrome-cli 的 daemon），不该被当成"账不上"
// 的外部客户端。
func markCDPClientLease(session string, now time.Time) {
	if session == "" {
		return
	}
	cdpClientLeaseMu.Lock()
	cdpClientLeaseUntil[session] = now.Add(cdpClientLeaseTTL).UnixMilli()
	cdpClientLeaseMu.Unlock()
}

// activeCDPClientLeases 报告当前仍在有效期内的租约数量，顺带清掉已过期的条目。
func activeCDPClientLeases(now time.Time) int {
	cdpClientLeaseMu.Lock()
	defer cdpClientLeaseMu.Unlock()
	nowMs := now.UnixMilli()
	n := 0
	for session, until := range cdpClientLeaseUntil {
		if nowMs < until {
			n++
		} else {
			delete(cdpClientLeaseUntil, session)
		}
	}
	return n
}

// CDPClientLease 供 chrome-cli 的 daemon 进程调用：声明自己持有一条正被追踪的
// 外部 CDP 连接，见 cdpClientLeaseTTL 注释。
func CDPClientLease(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	session := r.URL.Query().Get("session")
	if session == "" {
		writeErr(w, http.StatusBadRequest, "缺少 session 参数")
		return
	}
	markCDPClientLease(session, time.Now())
	writeData(w, map[string]any{"ok": true})
}

// trackCDPConn 供 browserd 自己每一处 dial CDP WebSocket 的地方调用，返回值在
// defer 里调用释放计数。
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

// saveFrozenTabsLocked 落盘（尽力而为，失败只影响 browserd 重启后的恢复）。
// 调用方须持有 frozenMu。
func saveFrozenTabsLocked() {
	b, err := json.Marshal(frozenTabs)
	if err != nil {
		return
	}
	_ = os.WriteFile(frozenTabsFile, b, 0o644)
}

// markBusyUntil/isBusy 供 chrome-cli 的 `chrome wait` 用：一次性长阻塞等待
// （比如 --for-text 轮询后端慢任务，超时可以设到几分钟）不落地 activate_page，
// 不会刷新 tabOwners.used；如果只吃 used 的 2 分钟阈值，等待期间标签会被冻结，
// Page.setWebLifecycleState('frozen') 暂停的 JS/定时器可能正是页面用来推进这个
// 等待条件的东西，冻结了等待可能永远等不到、白白超时。用一个到期时间而不是
// 「开始/结束」两次调用配对：等待方在开始前报一次「我大概要等多久」（timeout
// 加个缓冲）即可，不需要在 defer/finally 里可靠地调用「结束」——那种配对一旦
// 「结束」调用因为异常/网络问题丢了，租约就会永久卡死不过期，风险比"到期后
// 自动恢复正常冻结逻辑、最多晚几分钟"更大。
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

// markWatched/unmarkWatched 供 screencast.go 的 StreamHandler 在连接建立/断开时
// 调用：正被镜像观看的标签不能被冻结（冻结了画面会卡住，观看体验直接坏掉）。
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
		delete(frozenTabs, id) // 不冻结的标签不用占地方，键不存在等价于 false
	}
	saveFrozenTabsLocked()
	frozenMu.Unlock()
}

// freezeTab/wakeTab 发送 Page.setWebLifecycleState，见文件顶部注释。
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

// touchTab 供 /tabs/{id}/touch 调用：刷新"最近使用"时间戳，冻结了的话顺带唤醒。
// 只在真的冻结时才发唤醒的 CDP 命令——chrome-cli 现在每个变更动词都会调这个
// 端点，镜像面板每次建连也会调（见 screencast.go），多数时候标签根本没被冻结，
// 无条件发会给这两条热路径（尤其是镜像连接首帧）都白加一次同步 CDP 往返
// （实测在假 CDP/连接不稳时可能顶到 withTab 内部的超时，把首帧拖慢好几秒）。
// frozenTabs 现在落盘持久化（见文件顶部注释），browserd 自己重启后能读回
// 之前的冻结记账，isFrozen 的判断依然准确，不需要靠"无条件唤醒"兜底。
//
// busyMs>0 时顺带续一个 busy 租约（见 markBusyUntil 注释），供 `chrome wait`
// 这类可能超过 hibernateIdleTimeout 的长阻塞操作用。
func touchTab(id string, busyMs int64) {
	tabOwners.touch(id)
	if busyMs > 0 {
		markBusyUntil(id, time.Now().UnixMilli()+busyMs)
	}
	if isFrozen(id) {
		_ = wakeTab(id) // 尽力而为：唤醒失败不阻塞调用方本来要做的操作
	}
}

// shouldHibernate 是 hibernateIdleTabs 去掉了 CDP/listPages 依赖的纯逻辑版本
// （单测直接灌参数，不需要真的连 Chrome）：无主标签（首页）、正被观看的、正在
// 录制期间的、有效 busy 租约还没到期的、还没被真实用过的（lastUsed==0，比如
// 刚 claim 还没来得及用）、以及没到超时的，都不冻结。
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

// hibernateIdleTabs 周期扫描所有存活标签，对超过 hibernateIdleTimeout 无活动的
// 标签冻结。已经冻结的跳过（幂等），避免每轮都白发 CDP 命令。
func hibernateIdleTabs() {
	if hibernateIdleTimeout <= 0 {
		return
	}
	t := time.NewTicker(30 * time.Second)
	defer t.Stop()
	for range t.C {
		// 不能用 ownedChromeRunning()——它只认"这个进程实例自己拉起的"，browserd
		// 中途被重启过（self-heal/手动重启）后，Chrome 可能是孤儿继续存活
		// （见 findOrphanedChromePid），chrome 变量在新进程里是 nil，
		// ownedChromeRunning() 会一直返回 false，导致重启后冻结节流永久停摆，
		// 直到有人手动 shutdown+重新拉起 Chrome 才会恢复。alive() 直接探测 CDP
		// 端口是否可达，不关心是谁拉起的，才是这里真正要问的问题。
		if !alive() {
			continue
		}
		hibernateTick(time.Now())
	}
}

// hibernateTick 是 hibernateIdleTabs 单次扫描的实现，拆出来是为了不依赖真实
// ticker 就能单测"CDP 查询失败这一轮该怎么处理"。
func hibernateTick(now time.Time) {
	// 有外部 CDP 客户端（LLM 的 playwright 等不经过 chrome CLI、直接连 CDP 端口
	// 的场景）挂着时整轮跳过，不冻结任何标签——那类客户端的操作不会打 /tabs/
	// {id}/touch，也不会走 busy_ms 租约，tabOwners.used 对它们来说完全是盲区。
	// cdpClientCount() 数的是端口上全部已建立 TCP 连接，分不清是谁的，要减掉
	// 两块已知、真正被追踪着的连接才能得到"账不上的外部连接数"：
	//   - ourCDPConns：browserd 自己的连接（镜像面板 StreamHandler、录屏、
	//     withTab 的临时连接），见 trackCDPConn。
	//   - activeCDPClientLeases：chrome-cli daemon 复用的那条 Playwright CDP
	//     连接，虽然不是 browserd 拉的，但它的每条变更动词都老实经
	//     /tabs/{id}/touch 报告活跃，不是真的"账不上"，见 cdpClientLeaseTTL 注释。
	// 不减掉这两块的话，只要镜像面板开着、或者 chrome-cli daemon 还连着（哪怕
	// 已经空闲很久），hibernateTick 就会把整轮跳过，正常 agent 使用场景下冻结
	// 节流基本不会触发，形同虚设。跟 idleReaper 判断"要不要回收 Chrome"用的是
	// 同一个原始信号，但那边天然更保守也没问题（最多晚点回收），这里不能照搬，
	// 会直接废掉整个节流功能。
	if int64(cdpClientCount()) > ourCDPConns.Load()+int64(activeCDPClientLeases(now)) {
		return
	}
	recording := hasActiveRecording()
	pages, ok := listPagesOK()
	if !ok {
		// 查不清楚这一轮谁还活着，不能把它当成"都不在了"——不然会把 frozenTabs/
		// busyUntilMs 里现有记账当场清空：Chrome 可能只是这次查询没答上来，
		// 上面记的那些标签实际还在，可能还真是 frozen 状态，一清空 isFrozen
		// 就会误判成"没冻结"，/touch 该发的唤醒命令就被跳过；长 chrome wait
		// 挂着的 busy 租约也会被这次误清掉，等不到超时保护就被中途冻结。
		// 下一轮查询恢复正常后再补上清理，跳过这一轮就好，不用特殊处理。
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
		// 竞态窗口：freezeTab 内部要发一次真实 CDP 往返，这期间标签完全可能
		// 刚好被摸了（智能体发来一条操作、或镜像面板刚好建连）——touch 那一刻
		// isFrozen 还是 false（这次冻结还没落地），不会触发唤醒；等这次冻结的
		// CDP 调用真正生效，会把这次"刚被用过"的意图悄悄盖掉，标签就这么莫名
		// 其妙卡在冻结态。落地后用同一份 now 重新核对一次：状态已经不满足冻结
		// 条件（被摸过/被看/busy）就立刻唤醒回来，纠正这个窗口期的竞态。
		if shouldHibernate(owner, p.ID, tabOwners.lastUsed(p.ID), now, recording) {
			log.Printf("标签闲置超过 %s，冻结节流 session=%s tab=%s", hibernateIdleTimeout, owner, p.ID)
		} else {
			_ = wakeTab(p.ID)
		}
	}
	// 标签已经不存在了，冻结状态标记也没意义了，顺手清理，避免 map 无限增长。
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
	// busy 租约同理：标签没了，或者租约已经过期，都清掉。
	busyMu.Lock()
	for id, until := range busyUntilMs {
		if !live[id] || now.UnixMilli() >= until {
			delete(busyUntilMs, id)
		}
	}
	busyMu.Unlock()
}
