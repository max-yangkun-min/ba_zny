package main

import (
	"encoding/json"
	"os"
	"sync"
	"time"
)

var maxTabsTotal = envInt("BROWSERD_MAX_TABS_TOTAL", 30)

var ownersFile = envOr("BROWSERD_TAB_SESSIONS_FILE", "/tmp/blade-browserd-tab-sessions.json")

var tabOwners = loadOwners()

var shutdownGuardMu sync.Mutex

var (
	creationLeaseMu    sync.Mutex
	creationLeaseUntil = map[string]int64{}
)

func markCreationLease(session string, untilMs int64) {
	if session == "" {
		return
	}
	creationLeaseMu.Lock()
	creationLeaseUntil[session] = untilMs
	creationLeaseMu.Unlock()
}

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
	owners map[string]string
	used   map[string]int64
}

func loadOwners() *ownerRegistry {
	r := &ownerRegistry{owners: map[string]string{}, used: map[string]int64{}}
	if b, err := os.ReadFile(ownersFile); err == nil {
		_ = json.Unmarshal(b, &r.owners)
	}
	now := time.Now().UnixMilli()
	for tabID := range r.owners {
		r.used[tabID] = now
	}
	return r
}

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
	r.used[tabID] = time.Now().UnixMilli()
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

func otherSessionOwnsTabs(session string) bool {
	if !chromeMightBeRunning() {
		return false
	}
	if otherSessionHasPendingCreation(session, time.Now()) {
		return true
	}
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

func tabsOwnedByOtherSession(pages []target, owners *ownerRegistry, session string) bool {
	for _, p := range pages {
		owner := owners.ownerOf(p.ID)
		if owner != "" && owner != session {
			return true
		}
	}
	return false
}

func enforceTabCaps(session, keep string) {
	pages := livePages()
	if maxTabs > 0 && session != "" {
		owned := make([]target, 0, len(pages))
		for _, p := range pages {
			if p.ID != keep && tabOwners.ownerOf(p.ID) == session {
				owned = append(owned, p)
			}
		}
		for len(owned) >= maxTabs {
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
		if last := pages[len(pages)-1]; last.ID != keep {
			_ = closeTab(last.ID)
			pages = livePages()
		}
	}
	if maxTabsTotal > 0 && len(pages) >= maxTabsTotal {
		victim := ""
		for i := len(pages) - 1; i >= 0; i-- {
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

func adoptNewestOrphan(session string) {
	if session == "" {
		return
	}
	time.Sleep(150 * time.Millisecond)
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
