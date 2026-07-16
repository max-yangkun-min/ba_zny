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
func livePages() []target {
	pages := listPages()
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
