package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func newTestRegistry(t *testing.T) *ownerRegistry {
	t.Helper()
	old := ownersFile
	ownersFile = filepath.Join(t.TempDir(), "owners.json")
	t.Cleanup(func() { ownersFile = old })
	return loadOwners()
}

func TestOwnerRegistryClaimAndGuard(t *testing.T) {
	r := newTestRegistry(t)
	r.claim("tab-a", "sess-1")
	r.claim("tab-b", "sess-2")
	if got := r.ownerOf("tab-a"); got != "sess-1" {
		t.Fatalf("ownerOf(tab-a) = %q, want sess-1", got)
	}
	if got := r.ownerOf("tab-unknown"); got != "" {
		t.Fatalf("ownerOf(unknown) = %q, want empty", got)
	}
	// 空参数不登记
	r.claim("", "sess-1")
	r.claim("tab-c", "")
	if got := r.ownerOf("tab-c"); got != "" {
		t.Fatalf("空 session 不应登记, got %q", got)
	}
}

func TestOwnerRegistryPersistAcrossRestart(t *testing.T) {
	r := newTestRegistry(t)
	r.claim("tab-a", "sess-1")
	// 模拟 browserd 重启：重新从盘上加载
	r2 := loadOwners()
	if got := r2.ownerOf("tab-a"); got != "sess-1" {
		t.Fatalf("重启后 ownerOf(tab-a) = %q, want sess-1", got)
	}
}

// TestOwnerRegistryRestoresUsedTimestampAcrossRestart 复现了 Codex review 抓到
// 的真实 bug：ownerRegistry.used（LRU/最近使用时间戳）只在内存里记账，不落盘。
// browserd 重启（self-heal/手动重启）后，owners 从磁盘恢复了，但 used 是空的，
// 所有恢复的标签 lastUsed 都是零值——shouldHibernate 的 lastUsed==0 分支专门
// 给"刚建、还没用过"的新标签一个豁免期，这时会误判：Chrome 若是孤儿继续存活，
// 这些标签可能早就该冻结了，却因为这次重启被永久豁免（永远不会再被冻结，除非
// 有人手动碰它们），2 分钟闲置冻结对重启后恢复的标签形同虚设。
func TestOwnerRegistryRestoresUsedTimestampAcrossRestart(t *testing.T) {
	r := newTestRegistry(t)
	r.claim("tab-a", "sess-1")

	// 模拟 browserd 重启：重新从盘上加载。
	r2 := loadOwners()
	if got := r2.lastUsed("tab-a"); got == 0 {
		t.Fatal("重启后恢复的标签 lastUsed 不该是零值，否则会被 shouldHibernate 永久豁免冻结")
	}
}

func TestOwnerRegistryPrune(t *testing.T) {
	r := newTestRegistry(t)
	r.claim("tab-a", "sess-1")
	r.claim("tab-b", "sess-1")
	r.prune(map[string]bool{"tab-b": true})
	if got := r.ownerOf("tab-a"); got != "" {
		t.Fatalf("prune 后 tab-a 应无主, got %q", got)
	}
	if got := r.ownerOf("tab-b"); got != "sess-1" {
		t.Fatalf("prune 不应误删存活 tab, got %q", got)
	}
	// prune 结果也应落盘
	r2 := loadOwners()
	if got := r2.ownerOf("tab-a"); got != "" {
		t.Fatalf("prune 后重载 tab-a 应无主, got %q", got)
	}
}

func TestTabsOwnedByOtherSessionIgnoresUnownedTabs(t *testing.T) {
	r := newTestRegistry(t)
	// browserd 自带的导航主页这类无主标签不该让"关闭 Chrome"永远被挡住。
	pages := []target{{ID: "home-tab"}}
	if tabsOwnedByOtherSession(pages, r, "sess-1") {
		t.Fatal("无主标签不该算别的会话拥有")
	}
}

func TestTabsOwnedByOtherSessionDetectsOtherOwner(t *testing.T) {
	r := newTestRegistry(t)
	r.claim("tab-a", "sess-1")
	r.claim("tab-b", "sess-2")
	pages := []target{{ID: "tab-a"}, {ID: "tab-b"}}
	if !tabsOwnedByOtherSession(pages, r, "sess-1") {
		t.Fatal("存在归属 sess-2 的标签，应判定为「有别的会话在用」")
	}
	if tabsOwnedByOtherSession([]target{{ID: "tab-a"}}, r, "sess-1") {
		t.Fatal("只有本会话自己的标签时不该判定为「有别的会话在用」")
	}
}

func TestTabsOwnedByOtherSessionEmptyCallerIsStrict(t *testing.T) {
	r := newTestRegistry(t)
	r.claim("tab-a", "sess-1")
	pages := []target{{ID: "tab-a"}}
	if !tabsOwnedByOtherSession(pages, r, "") {
		t.Fatal("调用方未声明会话时，任何已归属标签都该算「别人的」，从严处理")
	}
}

// TestLivePagesDoesNotPruneOnQueryFailure 复现了实测踩到的真实 bug：CDP 查询
// （/json）失败时，旧实现把返回的空列表当成"真的没有标签了"去 prune 归属表，
// 一次网络抖动/CDP 响应短暂卡住就能把全体会话的标签归属记录误删。查询失败
// 时应该原样跳过 prune，保留现有归属记录不动。
func TestLivePagesDoesNotPruneOnQueryFailure(t *testing.T) {
	oldCDPBase, oldOwners := CDPBase, tabOwners
	t.Cleanup(func() { CDPBase = oldCDPBase; tabOwners = oldOwners })
	CDPBase = fakeCDPUnreachable(t)
	tabOwners = &ownerRegistry{owners: map[string]string{"tab-a": "sess-1"}, used: map[string]int64{}}

	livePages()

	if got := tabOwners.ownerOf("tab-a"); got != "sess-1" {
		t.Fatalf("CDP 查询失败时不该 prune 掉现有归属记录，ownerOf(tab-a) = %q, want sess-1", got)
	}
}

func resetCreationLease(t *testing.T) {
	t.Helper()
	creationLeaseMu.Lock()
	old := creationLeaseUntil
	creationLeaseUntil = map[string]int64{}
	creationLeaseMu.Unlock()
	t.Cleanup(func() {
		creationLeaseMu.Lock()
		creationLeaseUntil = old
		creationLeaseMu.Unlock()
	})
}

// TestOtherSessionHasPendingCreationIgnoresOwnSession 覆盖 creationLease 的
// 会话隔离：sess-A 自己占的租约不该拦住 sess-A 自己紧接着的 shutdown 检查。
func TestOtherSessionHasPendingCreationIgnoresOwnSession(t *testing.T) {
	resetCreationLease(t)
	now := time.Now()
	markCreationLease("sess-A", now.Add(5*time.Second).UnixMilli())

	if otherSessionHasPendingCreation("sess-A", now) {
		t.Fatal("自己会话的创建租约不该被自己的 shutdown 检查当成冲突")
	}
	if !otherSessionHasPendingCreation("sess-B", now) {
		t.Fatal("别的会话的创建租约应该被当成冲突")
	}
}

// TestOtherSessionHasPendingCreationExpires 覆盖租约自然过期：chrome new 走到
// claim_tab 之前 chrome-cli 崩了也不会永久卡住后续的 shutdown。
func TestOtherSessionHasPendingCreationExpires(t *testing.T) {
	resetCreationLease(t)
	now := time.Now()
	markCreationLease("sess-A", now.Add(1*time.Second).UnixMilli())

	if !otherSessionHasPendingCreation("sess-B", now) {
		t.Fatal("租约还没到期，应该判定为有冲突")
	}
	later := now.Add(2 * time.Second)
	if otherSessionHasPendingCreation("sess-B", later) {
		t.Fatal("租约已经过期，不该再判定为有冲突")
	}
}

// TestOtherSessionOwnsTabsRespectsCreationLease 端到端验证：chrome new 在
// ctx.new_page() 之前占的租约生效期间，otherSessionOwnsTabs 对别的会话应该
// 保守地当成"有别的会话在用"——即使这时候 /json 还看不到那个刚创建、还没
// 认领的标签。
func TestOtherSessionOwnsTabsRespectsCreationLease(t *testing.T) {
	resetCreationLease(t)
	oldCDPBase, oldPidFile := CDPBase, chromePidFile
	oldOwners := tabOwners
	t.Cleanup(func() {
		CDPBase = oldCDPBase
		chromePidFile = oldPidFile
		tabOwners = oldOwners
	})
	// /json 正常答一个空列表（不是查询失败）：这样才能确认拦住 sess-A 的确实是
	// 创建租约本身，而不是无关的"CDP 查不清楚"fail-closed 路径。
	mux := http.NewServeMux()
	mux.HandleFunc("/json", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode([]target{})
	})
	fake := httptest.NewServer(mux)
	t.Cleanup(fake.Close)
	CDPBase = fake.URL
	chromePidFile = filepath.Join(t.TempDir(), "chrome.pid")
	tabOwners = &ownerRegistry{owners: map[string]string{}, used: map[string]int64{}}

	port, err := strconv.Atoi(fake.URL[strings.LastIndex(fake.URL, ":")+1:])
	if err != nil {
		t.Fatalf("解析假 CDP 端口失败: %v", err)
	}
	proc := spawnFakeChrome(t, port) // chromeMightBeRunning() 得判真，租约检查才会被走到
	writeChromePidFile(proc.Pid)

	markCreationLease("sess-B", time.Now().Add(5*time.Second).UnixMilli())

	if !otherSessionOwnsTabs("sess-A") {
		t.Fatal("sess-B 的创建租约还在生效期内，sess-A 的 shutdown 检查应该认为有冲突")
	}
	if otherSessionOwnsTabs("sess-B") {
		t.Fatal("sess-B 自己的创建租约不该拦住 sess-B 自己的 shutdown 检查")
	}
}

// TestOtherSessionOwnsTabsBoundedWhenCDPWedged 复现了 Codex review 抓到的真实
// bug：CDP 卡死（Chrome 活着但 /json 不回包）时，otherSessionOwnsTabs 里的查询
// 如果借用 cdpHTTP 全局的 10s 超时，chrome-cli 的 shutdown_verb 只给 /shutdown
// 响应等 10s（见 chrome-cli/chrome）——这次守卫检查自己就把预算耗光的话，agent
// 会先超时收到一句笼统的"浏览器服务不可达"，看不到 ShutdownHandler 真正想给的
// "有别的会话在用、带 --confirm 重试"这条更有用的拒绝理由。
func TestOtherSessionOwnsTabsBoundedWhenCDPWedged(t *testing.T) {
	oldCDPBase, oldPidFile := CDPBase, chromePidFile
	t.Cleanup(func() { CDPBase = oldCDPBase; chromePidFile = oldPidFile })

	// accept 连接但永远不回包，模拟"CDP 卡死"（区别于连接被拒绝那种毫秒级快速
	// 失败），只有这种失效模式才会真的把 cdpHTTP 的全局超时吃满。
	block := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		<-block
	}))
	t.Cleanup(srv.Close)
	t.Cleanup(func() { close(block) })
	CDPBase = srv.URL
	chromePidFile = filepath.Join(t.TempDir(), "chrome.pid")

	proc := spawnFakeChrome(t, cdpPort())
	writeChromePidFile(proc.Pid) // chromeMightBeRunning() 得判真，才会真的走到查询这一步

	start := time.Now()
	if !otherSessionOwnsTabs("sess-A") {
		t.Fatal("CDP 卡死查不清楚时应该保守地当成有冲突（fail-closed）")
	}
	elapsed := time.Since(start)
	if elapsed > 8*time.Second {
		t.Fatalf("CDP 卡死时 otherSessionOwnsTabs 耗时 %v，超出 chrome-cli 的 10s 客户端超时留的安全余量", elapsed)
	}
}

func TestOwnerRegistryCorruptFileFallsBack(t *testing.T) {
	old := ownersFile
	dir := t.TempDir()
	ownersFile = filepath.Join(dir, "owners.json")
	t.Cleanup(func() { ownersFile = old })
	if err := os.WriteFile(ownersFile, []byte("not-json"), 0o644); err != nil {
		t.Fatal(err)
	}
	r := loadOwners()
	if r.owners == nil {
		t.Fatal("损坏文件应回退为空表而不是 nil")
	}
	r.claim("tab-a", "sess-1")
	if got := r.ownerOf("tab-a"); got != "sess-1" {
		t.Fatalf("回退后应可正常登记, got %q", got)
	}
}
