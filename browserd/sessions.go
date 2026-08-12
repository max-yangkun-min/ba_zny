// sessions.go：标签页 ↔ 会话的归属注册表（浏览器接入会话隔离）。
//
// 设计：Chrome 按用户一台（profile 共享 = 登录态按用户），标签页按会话分组——
// 每个 tab 记录归属的 session_id，/tabs 列表、镜像流、tab 操作都按会话过滤/守卫，
// 多个会话并行工作互不相见、互不相踩。归属来源：
//   - 面板/代理新建 tab（POST /tabs?session=）
//   - chrome CLI 自建 page 后注册（POST /tabs/{id}/claim?session=）
//   - 页面自己弹的新窗口（windowOpen）由镜像流按会话收养（见 screencast.go）
//
// 注册表落盘 /tmp（容器内），browserd 被 self-heal 重拉后恢复；Chrome 重启后
// target id 全变，靠 prune 对齐存活列表自动清理。
package main

import (
	"encoding/json"
	"os"
	"sync"
	"time"
)

// maxTabsTotal 是全局兜底上限（0 = 不限）：无论多少会话，标签总数不超过它，
// 超出时优先关无主 tab，再关最久未活跃的。每会话上限见 maxTabs（main.go）。
var maxTabsTotal = envInt("BROWSERD_MAX_TABS_TOTAL", 30)

var ownersFile = envOr("BROWSERD_TAB_SESSIONS_FILE", "/tmp/blade-browserd-tab-sessions.json")

var tabOwners = loadOwners()

// shutdownGuardMu 序列化"新建/认领标签"和"主动 shutdown 的检查+执行"这两类
// 操作，防一个 TOCTOU 竞态：ShutdownHandler 查过一遍 otherSessionOwnsTabs()
// 确认没有别的会话拥有标签、准备放行，但在这之后、真正调用 Shutdown() 杀掉
// Chrome 之前，另一个会话的 NewTab/ClaimTab 请求插了进来——它们跟这次检查不
// 共享任何锁，创建/认领的标签这次检查根本看不见。不堵住这个窗口，一次没带
// --confirm 的 shutdown 就可能干掉别的会话刚创建、这个检查本该拦住的标签。
// NewTab/ClaimTab 拿锁覆盖从"可能创建/认领新标签"到"标签在 tabOwners 里落地"
// 的全过程，不能只锁最后的 claim() 调用——否则标签已经在 Chrome 里创建/存在，
// 只是还没来得及登记，Shutdown() 依然可能先把它杀了，registration 变成给一个
// 已经不存在的标签认领，问题没被真正堵住。
var shutdownGuardMu sync.Mutex

// creationLease：chrome-cli 的 `chrome new` 直接用自己的 Playwright 连接
// ctx.new_page() 建页面，不经过 browserd 的 POST /tabs——这个创建动作完全在
// shutdownGuardMu 覆盖范围之外，等 claim_tab（POST /tabs/{id}/claim）把它
// 拿进锁里时，页面早就已经存在了。这段"页面已经在 Chrome 里、还没轮到
// claim_tab"的窗口，用一个租约（跟 hibernate.go 的 busyUntilMs 同一个思路：
// 自然过期而不是"开始/结束"两次调用配对，chrome-cli 半路崩了也不会永久卡死）
// 让 otherSessionOwnsTabs 知道"这个会话正在建标签，先当成有冲突处理"。
var (
	creationLeaseMu    sync.Mutex
	creationLeaseUntil = map[string]int64{} // session -> 租约到期的 UnixMilli
)

// markCreationLease 供 /tabs/creation-lease 调用：session 即将创建一个标签，
// 在租约到期前，otherSessionOwnsTabs 对"别的会话"会保守地当成"有"处理。
func markCreationLease(session string, untilMs int64) {
	if session == "" {
		return
	}
	creationLeaseMu.Lock()
	creationLeaseUntil[session] = untilMs
	creationLeaseMu.Unlock()
}

// otherSessionHasPendingCreation 报告是否存在"别的会话"仍在租约期内的建标签
// 意图。自己会话的租约不算——不会拦住自己紧接着的 shutdown。
func otherSessionHasPendingCreation(session string, now time.Time) bool {
	creationLeaseMu.Lock()
	defer creationLeaseMu.Unlock()
	nowMs := now.UnixMilli()
	for s, until := range creationLeaseUntil {
		if s == session {
			continue
		}
		if nowMs < until {
			return true
		}
	}
	return false
}

type ownerRegistry struct {
	mu     sync.Mutex
	owners map[string]string // targetID -> sessionID
	used   map[string]int64  // targetID -> 最近使用(激活/导航/新建/被观看)的 UnixMilli；仅内存，用于 LRU 驱逐
}

func loadOwners() *ownerRegistry {
	r := &ownerRegistry{owners: map[string]string{}, used: map[string]int64{}}
	if b, err := os.ReadFile(ownersFile); err == nil {
		_ = json.Unmarshal(b, &r.owners)
	}
	// used 只在内存里记账，不落盘（见字段注释），browserd 重启（self-heal/手动
	// 重启）后从磁盘恢复的 owners 天然缺一份 used：如果留成零值，
	// shouldHibernate 的 lastUsed==0 分支会把这些标签当成"刚建、还没用过"永久
	// 豁免冻结——Chrome 若是孤儿继续存活（见 findOrphanedChromePid），这些标签
	// 可能早就该冻结了，却因为这次重启白白免疫到天荒地老。用"重启这一刻"当
	// 起点补一份 used，让它们正常进入按闲置时长倒计时——跟真实最后使用时刻比
	// 会晚一点（最多晚一个 hibernateIdleTimeout），但好过永久豁免。
	now := time.Now().UnixMilli()
	for tabID := range r.owners {
		r.used[tabID] = now
	}
	return r
}

// touch 记录 tab 最近一次被使用（激活/导航/新建/被镜像观看）的时刻，供超限时按最久
// 未用（LRU）驱逐——而不是按创建序关最老的（用户可能一直在用某个创建得早的标签）。
func (r *ownerRegistry) touch(tabID string) {
	if tabID == "" {
		return
	}
	r.mu.Lock()
	r.used[tabID] = time.Now().UnixMilli()
	r.mu.Unlock()
}

func (r *ownerRegistry) lastUsed(tabID string) int64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.used[tabID]
}

// saveLocked 落盘（尽力而为，失败只影响 browserd 重启后的恢复）。调用方须持锁。
func (r *ownerRegistry) saveLocked() {
	b, err := json.Marshal(r.owners)
	if err != nil {
		return
	}
	_ = os.WriteFile(ownersFile, b, 0o644)
}

func (r *ownerRegistry) claim(tabID, session string) {
	if tabID == "" || session == "" {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.used[tabID] = time.Now().UnixMilli() // 新建/收养即算一次使用
	if r.owners[tabID] == session {
		return
	}
	r.owners[tabID] = session
	r.saveLocked()
}

func (r *ownerRegistry) ownerOf(tabID string) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.owners[tabID]
}

// prune 清掉已不存在的 tab 的归属记录（Chrome 重启 / tab 关闭后对齐）。
func (r *ownerRegistry) prune(live map[string]bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	changed := false
	for id := range r.owners {
		if !live[id] {
			delete(r.owners, id)
			delete(r.used, id)
			changed = true
		}
	}
	for id := range r.used {
		if !live[id] {
			delete(r.used, id)
		}
	}
	if changed {
		r.saveLocked()
	}
}

// livePages 返回存活 page 列表并顺带 prune 归属表（所有会话视图的统一入口）。
// 查询本身失败时不 prune——失败返回的空列表不代表"真的没有标签了"，按它清空
// 归属表会把一次 CDP 抖动放大成全体会话的标签归属记录被误删。
func livePages() []target {
	pages, ok := listPagesOK()
	if !ok {
		return pages
	}
	live := make(map[string]bool, len(pages))
	for _, p := range pages {
		live[p.ID] = true
	}
	tabOwners.prune(live)
	return pages
}

// sessionPages 返回归属指定会话的 page（保持 /json 的活跃序）。session 为空 = 全部。
func sessionPages(session string) []target {
	pages := livePages()
	if session == "" {
		return pages
	}
	out := pages[:0]
	for _, p := range pages {
		if tabOwners.ownerOf(p.ID) == session {
			out = append(out, p)
		}
	}
	return out
}

// otherSessionOwnsTabs 报告当前存活标签页里是否存在归属"别的会话"的。
// 供 ShutdownHandler 判断"关闭这个共享 Chrome 会不会波及别的会话"。
//
// 查不清楚（CDP 查询失败）时保守地当成"有"处理，不能当成"没有"——不然一次
// 网络抖动/CDP 响应短暂卡住，就能悄悄绕过跨会话保护，把可能还在用的共享
// Chrome 直接关掉。ShutdownHandler 就是这个函数唯一的消费方，其它场景（/tabs
// 展示等）用 livePages()/listPages() 本来就是失败即空、合理降级，不用这个。
//
// 但 fail closed 只在"Chrome 可能真的在跑、只是这次查不清楚"时才有意义——
// Chrome 已经不在跑了（idle 回收后、崩溃后、或 browserd 刚起还没人碰过浏览器）
// 时 /json 同样连不上，若不加区分，一次普通的 `chrome shutdown`（不带
// --confirm）会被误判成"别的会话在用"而拒绝，跟它自己承诺的"Chrome 没在跑
// 就是无害空操作"矛盾。chromeMightBeRunning() 不依赖网络，先排除"压根没有
// Chrome"这种不可能有冲突的情况。
func otherSessionOwnsTabs(session string) bool {
	if !chromeMightBeRunning() {
		return false
	}
	// 别的会话正在租约期内建标签（chrome-cli 的 chrome new 在 ctx.new_page()
	// 之前占的位置，见 creationLease 注释）：那个页面可能已经在 Chrome 里存在了，
	// 只是还没轮到 claim_tab 把它登记进 tabOwners，下面基于 pages/tabOwners 的
	// 检查看不见它，必须单独查这个信号。
	if otherSessionHasPendingCreation(session, time.Now()) {
		return true
	}
	// 用有预算上限的查询，不直接借 listPagesOK 的全局 10s 超时：这次查询挂在
	// chrome shutdown 的请求路径上，见 shutdownGuardQueryBudget 注释。
	pages, ok := listPagesOKBounded(shutdownGuardQueryBudget)
	if !ok {
		return true
	}
	live := make(map[string]bool, len(pages))
	for _, p := range pages {
		live[p.ID] = true
	}
	tabOwners.prune(live)
	return tabsOwnedByOtherSession(pages, tabOwners, session)
}

// tabsOwnedByOtherSession 是 otherSessionOwnsTabs 去掉了 CDP 依赖的纯逻辑版本
// （单测直接灌 pages，不需要真的连 Chrome）。无主标签（如 browserd 自带的导航
// 主页，本来就不归属任何会话）不算别人的——不然每次都会因为那个常驻的主页
// 标签而误判，谁都关不掉。session 为空（未声明会话的调用）视为任何已归属的
// 标签都算别人的，从严处理。
func tabsOwnedByOtherSession(pages []target, owners *ownerRegistry, session string) bool {
	for _, p := range pages {
		owner := owners.ownerOf(p.ID)
		if owner != "" && owner != session {
			return true
		}
	}
	return false
}

// enforceTabCaps 在新建/收养一个 tab 前腾位置：
//   - 会话内超上限（maxTabs 按会话计）→ 关该会话最久未活跃的 tab；
//   - 全局超兜底上限 → 优先关无主 tab，否则关全局最久未活跃的（keep 除外）。
//
// /json 列表按最近激活排序，末尾 ≈ 最久未用。keep 传刚建/刚收养的 tab id，防误关。
func enforceTabCaps(session, keep string) {
	pages := livePages()
	if maxTabs > 0 && session != "" {
		owned := make([]target, 0, len(pages))
		for _, p := range pages {
			if p.ID != keep && tabOwners.ownerOf(p.ID) == session {
				owned = append(owned, p)
			}
		}
		for len(owned) >= maxTabs { // 为新 tab 腾位：会话内保持 ≤ maxTabs-1
			// 关最久未用的（LRU）而不是最早创建的：/json 是创建序，直接关末尾会误伤
			// 用户一直在看/操作的老标签。按 touch 记录的最近使用时刻挑最久没碰的。
			// 默认取 /json 末尾（最早创建）：browserd 重启后 used 全为空（仅内存），
			// 此时时间戳全相等，退回"关最早创建的"旧行为，不会误关最新/活跃的 owned[0]。
			victim := len(owned) - 1
			for i := 0; i < len(owned); i++ {
				if tabOwners.lastUsed(owned[i].ID) < tabOwners.lastUsed(owned[victim].ID) {
					victim = i
				}
			}
			_ = closeTab(owned[victim].ID)
			owned = append(owned[:victim], owned[victim+1:]...)
		}
		pages = livePages()
	}
	if maxTabs > 0 && session == "" && len(pages) >= maxTabs {
		// 兼容旧行为：无会话维度时按全局 maxTabs 关最老的
		if last := pages[len(pages)-1]; last.ID != keep {
			_ = closeTab(last.ID)
			pages = livePages()
		}
	}
	if maxTabsTotal > 0 && len(pages) >= maxTabsTotal {
		victim := ""
		for i := len(pages) - 1; i >= 0; i-- { // 从最久未活跃端找无主 tab
			if pages[i].ID != keep && tabOwners.ownerOf(pages[i].ID) == "" {
				victim = pages[i].ID
				break
			}
		}
		if victim == "" {
			for i := len(pages) - 1; i >= 0; i-- {
				if pages[i].ID != keep {
					victim = pages[i].ID
					break
				}
			}
		}
		if victim != "" {
			_ = closeTab(victim)
		}
	}
}

// adoptNewestOrphan 把最近活跃的无主 tab 收养给会话（windowOpen 跟随：页面弹的新
// 窗口应归触发它的会话）。/json 按最近激活排序，从前往后第一个无主 tab ≈ 刚弹出的
// 那个（其余无主 tab 只有 Chrome 启动页等冷板凳）。轮询等 Chrome 把新 target 挂
// 出来，最多 ~2s；收养后执行会话上限。找不到（已被别处收养）静默放弃。
func adoptNewestOrphan(session string) {
	if session == "" {
		return
	}
	time.Sleep(150 * time.Millisecond) // 先让 Chrome 把新 target 挂到 /json，避免抢先收养了别的冷板凳
	for i := 0; i < 10; i++ {
		for _, p := range livePages() {
			if tabOwners.ownerOf(p.ID) != "" {
				continue
			}
			tabOwners.claim(p.ID, session)
			enforceTabCaps(session, p.ID)
			return
		}
		time.Sleep(200 * time.Millisecond)
	}
}
