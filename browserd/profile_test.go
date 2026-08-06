package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	neturl "net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func mustPrepare(t *testing.T, dir string, ttl time.Duration, now time.Time) {
	t.Helper()
	if err := prepareProfile(dir, ttl, now); err != nil {
		t.Fatalf("prepareProfile: %v", err)
	}
}

func writeStamp(t *testing.T, dir, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, profileStampName), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func writeMarker(t *testing.T, dir string) string {
	t.Helper()
	p := filepath.Join(dir, "Default", "Cookies")
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte("cookie-data"), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestPrepareProfileCreatesDirAndStamp(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "profile")
	now := time.Unix(1_700_000_000, 0)
	mustPrepare(t, dir, 168*time.Hour, now)

	b, err := os.ReadFile(filepath.Join(dir, profileStampName))
	if err != nil {
		t.Fatalf("stamp 未创建: %v", err)
	}
	if got := string(b); got != strconv.FormatInt(now.Unix(), 10) {
		t.Fatalf("stamp 内容 = %q, 期望首次创建时刻 %d", got, now.Unix())
	}
}

func TestPrepareProfileKeepsDataWithinTTL(t *testing.T) {
	dir := t.TempDir()
	created := time.Unix(1_700_000_000, 0)
	mustPrepare(t, dir, 168*time.Hour, created)
	marker := writeMarker(t, dir)

	// 第二天（TTL 内）：数据在，stamp 不变（创建时间起算的硬上限）
	mustPrepare(t, dir, 168*time.Hour, created.Add(24*time.Hour))
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("TTL 内数据被误清: %v", err)
	}
	b, _ := os.ReadFile(filepath.Join(dir, profileStampName))
	if string(b) != strconv.FormatInt(created.Unix(), 10) {
		t.Fatalf("stamp 被改写为 %q，TTL 应从首次创建起算而非最后使用", b)
	}
}

func TestPrepareProfileWipesExpired(t *testing.T) {
	dir := t.TempDir()
	created := time.Unix(1_700_000_000, 0)
	mustPrepare(t, dir, 168*time.Hour, created)
	marker := writeMarker(t, dir)

	// 明年：整目录清除重建，stamp 重置为新时刻
	now := created.Add(365 * 24 * time.Hour)
	mustPrepare(t, dir, 168*time.Hour, now)
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("超龄 profile 未被清除, stat err=%v", err)
	}
	b, err := os.ReadFile(filepath.Join(dir, profileStampName))
	if err != nil {
		t.Fatalf("重建后 stamp 缺失: %v", err)
	}
	if string(b) != strconv.FormatInt(now.Unix(), 10) {
		t.Fatalf("重建后 stamp = %q, 期望 %d", b, now.Unix())
	}
}

func TestPrepareProfileZeroTTLNeverExpires(t *testing.T) {
	dir := t.TempDir()
	created := time.Unix(1_700_000_000, 0)
	mustPrepare(t, dir, 0, created)
	marker := writeMarker(t, dir)

	mustPrepare(t, dir, 0, created.Add(10*365*24*time.Hour))
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("ttl=0 应永不过期，数据被清: %v", err)
	}
}

func TestPrepareProfileCorruptStampWipesWhenTTLOn(t *testing.T) {
	dir := t.TempDir()
	marker := writeMarker(t, dir)
	writeStamp(t, dir, "not-a-number")

	// 坏 stamp 按过期处理：否则坏 stamp = 永不过期，破坏 TTL 硬上限的可预测性
	now := time.Unix(1_700_000_000, 0)
	mustPrepare(t, dir, 168*time.Hour, now)
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("坏 stamp 未触发清除, stat err=%v", err)
	}
	b, _ := os.ReadFile(filepath.Join(dir, profileStampName))
	if string(b) != strconv.FormatInt(now.Unix(), 10) {
		t.Fatalf("重建后 stamp = %q, 期望 %d", b, now.Unix())
	}
}

func TestPrepareProfileCorruptStampRewrittenWhenTTLOff(t *testing.T) {
	dir := t.TempDir()
	marker := writeMarker(t, dir)
	writeStamp(t, dir, "garbage")

	now := time.Unix(1_700_000_000, 0)
	mustPrepare(t, dir, 0, now)
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("ttl=0 时坏 stamp 不应清数据: %v", err)
	}
	b, _ := os.ReadFile(filepath.Join(dir, profileStampName))
	if string(b) != strconv.FormatInt(now.Unix(), 10) {
		t.Fatalf("坏 stamp 应被重写为 %d, 实际 %q", now.Unix(), b)
	}
}

func TestPrepareProfileRemovesSingletonLocks(t *testing.T) {
	dir := t.TempDir()
	now := time.Unix(1_700_000_000, 0)
	mustPrepare(t, dir, 168*time.Hour, now)

	// SingletonLock 是 Chrome 写的悬空符号链接（hostname-pid），其余是普通文件
	if err := os.Symlink("somehost-12345", filepath.Join(dir, "SingletonLock")); err != nil {
		t.Fatal(err)
	}
	for _, n := range []string{"SingletonSocket", "SingletonCookie"} {
		if err := os.WriteFile(filepath.Join(dir, n), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	mustPrepare(t, dir, 168*time.Hour, now.Add(time.Hour))
	for _, n := range []string{"SingletonLock", "SingletonSocket", "SingletonCookie"} {
		if _, err := os.Lstat(filepath.Join(dir, n)); !os.IsNotExist(err) {
			t.Fatalf("残留锁 %s 未被清除, err=%v", n, err)
		}
	}
}

func TestNormalizeBrowserAuthURL(t *testing.T) {
	got, err := normalizeBrowserAuthURL("https://user:pass@example.com:8020/path?q=1#x")
	if err != nil {
		t.Fatal(err)
	}
	if got.String() != "https://example.com:8020/" {
		t.Fatalf("unexpected normalized URL: %s", got)
	}
	for _, raw := range []string{"", "file:///tmp/app.html", "example.com"} {
		if _, err := normalizeBrowserAuthURL(raw); err == nil {
			t.Fatalf("expected invalid URL: %q", raw)
		}
	}
}

// fakeChrome 是一台够用的假 Chrome：能列标签、能按 CDP 的 PUT /json/new 开标签、
// 能关标签，并在标签的 WebSocket 上应答 Runtime.evaluate。localStorage 用 map 存，
// 按 origin 隔离，这样断言可以直接看"某个 origin 最后到底存了什么"，而不是数 CDP
// 调用条数。
type fakeChrome struct {
	server *httptest.Server

	mu sync.Mutex
	// tabs：target id -> 标签当前 URL。
	tabs map[string]string
	// docOrigins：target id -> 文档当前 origin。
	docOrigins map[string]string
	// pendingCommits：target id -> 还要报几次 "null" 才算导航 commit。用来复现"新标签
	// 返回时文档还停在初始空白页（opaque origin），太早写 localStorage 会 SecurityError"
	// 这个真实时序。按次数而不是按时间，免得在慢机器上变成 flaky。
	pendingCommits map[string]int
	storage        map[string]map[string]string
	evaluated      []string
	// failOrigins：这些 origin 上的页面脚本一律报错，用来构造单个 origin 失败。
	failOrigins map[string]bool
	nextID      int
	newTabCount int
	commitDelay int
}

func newFakeChrome(t *testing.T) *fakeChrome {
	t.Helper()
	chrome := &fakeChrome{
		tabs:           map[string]string{},
		docOrigins:     map[string]string{},
		pendingCommits: map[string]int{},
		storage:        map[string]map[string]string{},
		failOrigins:    map[string]bool{},
	}
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	chrome.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/json":
			_ = json.NewEncoder(w).Encode(chrome.pages(r.Host))
		case r.URL.Path == "/json/new":
			// CDP 的约定是把目标 URL 整个塞进 query（不是 ?url=<...>）。
			raw, err := neturl.QueryUnescape(r.URL.RawQuery)
			if err != nil {
				http.Error(w, "bad url", http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(chrome.openTab(r.Host, raw))
		case strings.HasPrefix(r.URL.Path, "/json/close/"):
			chrome.closeTab(strings.TrimPrefix(r.URL.Path, "/json/close/"))
		case strings.HasPrefix(r.URL.Path, "/devtools/page/"):
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			chrome.serveCDP(conn, strings.TrimPrefix(r.URL.Path, "/devtools/page/"))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(chrome.server.Close)
	return chrome
}

func (f *fakeChrome) pages(host string) []target {
	f.mu.Lock()
	defer f.mu.Unlock()
	ids := make([]string, 0, len(f.tabs))
	for id := range f.tabs {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	pages := make([]target, 0, len(ids))
	for _, id := range ids {
		pages = append(pages, target{
			ID:                   id,
			Type:                 "page",
			URL:                  f.tabs[id],
			WebSocketDebuggerURL: "ws://" + host + "/devtools/page/" + id,
		})
	}
	return pages
}

// addTab 登记一个"用户本来就开着的"标签，文档已经在目标 URL 上。
func (f *fakeChrome) addTab(rawURL string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.nextID++
	id := fmt.Sprintf("T%d", f.nextID)
	f.tabs[id] = rawURL
	f.docOrigins[id] = originOf(rawURL)
	return id
}

// openTab 走 PUT /json/new 的路径：文档要过 commitDelay 次询问才算落到目标 origin。
func (f *fakeChrome) openTab(host, rawURL string) target {
	id := f.addTab(rawURL)
	f.mu.Lock()
	f.newTabCount++
	if f.commitDelay > 0 {
		f.pendingCommits[id] = f.commitDelay
	}
	f.mu.Unlock()
	return target{
		ID:                   id,
		Type:                 "page",
		URL:                  rawURL,
		WebSocketDebuggerURL: "ws://" + host + "/devtools/page/" + id,
	}
}

func (f *fakeChrome) closeTab(id string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.tabs, id)
	delete(f.docOrigins, id)
	delete(f.pendingCommits, id)
}

func (f *fakeChrome) openTabCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.tabs)
}

func (f *fakeChrome) newTabsOpened() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.newTabCount
}

func (f *fakeChrome) storedToken(origin, key string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.storage[origin][key]
}

// forgetToken 模拟消费方删掉 token：授权页在自动授权失败或拿到 401 时就会
// localStorage.removeItem（server 的 sdk_auth.py）。
func (f *fakeChrome) forgetToken(origin, key string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.storage[origin], key)
}

func (f *fakeChrome) failOrigin(origin string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.failOrigins[origin] = true
}

func (f *fakeChrome) evaluations() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.evaluated...)
}

// serveCDP 只实现 Runtime.evaluate，并且只认真解释这两类表达式：读 location.origin、
// 读写 localStorage——够覆盖同步逻辑，不用把 JS 引擎搬进测试。别的 CDP 方法一律回错误：
// 被修的 bug 本身就是"用错了 CDP 方法"，这道防线得设在方法名上，不能只靠参数长得像。
func (f *fakeChrome) serveCDP(conn *websocket.Conn, id string) {
	for {
		var message map[string]any
		if err := conn.ReadJSON(&message); err != nil {
			return
		}
		if method, _ := message["method"].(string); method != "Runtime.evaluate" {
			_ = conn.WriteJSON(map[string]any{
				"id":    message["id"],
				"error": map[string]any{"message": "unsupported method: " + method},
			})
			continue
		}
		params, _ := message["params"].(map[string]any)
		expression, _ := params["expression"].(string)

		f.mu.Lock()
		f.evaluated = append(f.evaluated, expression)
		docOrigin := f.docOrigins[id]
		if f.pendingCommits[id] > 0 {
			f.pendingCommits[id]--
			docOrigin = "null" // 导航还没 commit，仍停在初始空白文档
		}
		failed := f.failOrigins[docOrigin]
		f.mu.Unlock()

		result := map[string]any{"result": map[string]any{}}
		switch {
		case expression == "location.origin":
			result["result"] = map[string]any{"type": "string", "value": docOrigin}
		case failed || docOrigin == "null":
			// 未 commit 的空白文档是 opaque origin，碰 localStorage 就是这个错。
			result["exceptionDetails"] = map[string]any{
				"text":      "Uncaught",
				"exception": map[string]any{"description": "SecurityError: Access is denied for this document."},
			}
		default:
			key, value, ok := parseStorageExpression(expression)
			if ok {
				f.mu.Lock()
				if f.storage[docOrigin] == nil {
					f.storage[docOrigin] = map[string]string{}
				}
				if value == "" {
					delete(f.storage[docOrigin], key)
				} else {
					f.storage[docOrigin][key] = value
				}
				f.mu.Unlock()
			}
		}
		_ = conn.WriteJSON(map[string]any{"id": message["id"], "result": result})
	}
}

// parseStorageExpression 从 localStorage.setItem("k", "v") / removeItem("k") 里取出
// 键值；删除时 value 为空串。
func parseStorageExpression(expression string) (key, value string, ok bool) {
	var args string
	switch {
	case strings.HasPrefix(expression, "localStorage.setItem("):
		args = strings.TrimSuffix(strings.TrimPrefix(expression, "localStorage.setItem("), ")")
	case strings.HasPrefix(expression, "localStorage.removeItem("):
		args = strings.TrimSuffix(strings.TrimPrefix(expression, "localStorage.removeItem("), ")")
	default:
		return "", "", false
	}
	parts := strings.SplitN(args, ", ", 2)
	if json.Unmarshal([]byte(parts[0]), &key) != nil {
		return "", "", false
	}
	if len(parts) == 2 && json.Unmarshal([]byte(parts[1]), &value) != nil {
		return "", "", false
	}
	return key, value, true
}

func originOf(rawURL string) string {
	u, err := neturl.Parse(rawURL)
	if err != nil {
		return "null"
	}
	return browserAuthOrigin(u)
}

// useFakeChrome 把全局的 CDP 地址和各处落盘路径指向测试自己的临时环境。
func useFakeChrome(t *testing.T, chrome *fakeChrome) {
	t.Helper()
	oldBase, oldPath := CDPBase, browserAuthPath
	oldOriginsPath, oldOwnersFile := browserAuthOriginsPath, ownersFile
	authDir := t.TempDir()
	CDPBase = chrome.server.URL
	browserAuthPath = filepath.Join(authDir, "browser-auth.json")
	browserAuthOriginsPath = filepath.Join(authDir, "browser-auth-origins.json")
	ownersFile = filepath.Join(authDir, "tab-sessions.json")
	t.Cleanup(func() {
		CDPBase = oldBase
		browserAuthPath = oldPath
		browserAuthOriginsPath = oldOriginsPath
		ownersFile = oldOwnersFile
		resetBrowserAuthSync()
	})
	resetBrowserAuthSync()
}

func writeBrowserAuthConfig(t *testing.T, config browserAuthConfig) {
	t.Helper()
	raw, err := json.Marshal(config)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(browserAuthPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
}

func originSynced(origin string) bool {
	browserAuthMu.Lock()
	defer browserAuthMu.Unlock()
	_, done := browserAuthSyncedOrigins[origin]
	return done
}

// ageSyncedOrigins 把已同步时刻往前拨，模拟"过了刷新间隔"，避免测试里真的等分钟级。
func ageSyncedOrigins(by time.Duration) {
	browserAuthMu.Lock()
	defer browserAuthMu.Unlock()
	for origin, at := range browserAuthSyncedOrigins {
		browserAuthSyncedOrigins[origin] = at.Add(-by)
	}
}

func testAuthConfig(urls ...string) browserAuthConfig {
	return browserAuthConfig{
		Token:      "sk-blade-v3-current-user",
		StorageKey: "blade-sandbox-auth-token",
		URLs:       urls,
	}
}

// TestSyncBrowserAuthWritesIntoExistingTab：目标 origin 已经有标签时就地写入，一个新
// 标签都不开；同一份配置在刷新间隔内不重复写，Chrome 重启（重置同步标记）后必须重新
// 写进新实例。
func TestSyncBrowserAuthWritesIntoExistingTab(t *testing.T) {
	chrome := newFakeChrome(t)
	useFakeChrome(t, chrome)

	origin := "http://host.docker.internal:8020"
	chrome.addTab(origin + "/")
	config := testAuthConfig(origin)
	writeBrowserAuthConfig(t, config)

	if err := syncBrowserAuth(); err != nil {
		t.Fatal(err)
	}
	if got := chrome.storedToken(origin, config.StorageKey); got != config.Token {
		t.Fatalf("expected token stored for %s, got %q", origin, got)
	}
	if opened := chrome.newTabsOpened(); opened != 0 {
		t.Fatalf("existing tab must be reused, got %d new tabs", opened)
	}

	before := len(chrome.evaluations())
	if err := syncBrowserAuth(); err != nil {
		t.Fatal(err)
	}
	if after := len(chrome.evaluations()); after != before {
		t.Fatalf("expected deduplicated sync within the refresh window, got %d new evaluations", after-before)
	}

	resetBrowserAuthSync()
	if err := syncBrowserAuth(); err != nil {
		t.Fatal(err)
	}
	if after := len(chrome.evaluations()); after <= before {
		t.Fatal("expected reinjection after Chrome restart cleared the synced marks")
	}
}

// TestSyncBrowserAuthBootstrapsTabWhenNoneOpen 是这套机制最要紧的一条回归：沙盒里
// 平时根本没有 API origin 的标签，唯一会打开它的就是 SDK 授权页自己，而授权页一加载
// 就读 localStorage、读到空立刻跳手动登录，任何"等标签出现再写"的做法都追不上。所以
// 没有标签时必须自己开一个引导标签把 token 提前放进去，写完再关掉，不留痕迹。
func TestSyncBrowserAuthBootstrapsTabWhenNoneOpen(t *testing.T) {
	chrome := newFakeChrome(t)
	useFakeChrome(t, chrome)

	origin := "http://124.174.10.212:8020"
	config := testAuthConfig(origin)
	writeBrowserAuthConfig(t, config)

	if err := syncBrowserAuth(); err != nil {
		t.Fatal(err)
	}
	if got := chrome.storedToken(origin, config.StorageKey); got != config.Token {
		t.Fatalf("expected token stored via bootstrap tab, got %q", got)
	}
	if !originSynced(origin) {
		t.Fatal("expected origin to be marked synced after bootstrap write")
	}
	if opened := chrome.newTabsOpened(); opened != 1 {
		t.Fatalf("expected exactly one bootstrap tab, got %d", opened)
	}
	if count := chrome.openTabCount(); count != 0 {
		t.Fatalf("bootstrap tab must be closed again, got %d leftover tabs", count)
	}
}

// TestSyncBrowserAuthWaitsForBootstrapDocumentOrigin 覆盖踩过的坑：新标签返回时导航
// 往往还没 commit，执行上下文还是初始空白文档（opaque origin），这时候碰 localStorage
// 会直接 SecurityError。必须等文档真的落到目标 origin 再写。
func TestSyncBrowserAuthWaitsForBootstrapDocumentOrigin(t *testing.T) {
	chrome := newFakeChrome(t)
	chrome.commitDelay = 2 // 前两次问 location.origin 都还停在空白文档
	useFakeChrome(t, chrome)

	origin := "http://124.174.10.212:8020"
	config := testAuthConfig(origin)
	writeBrowserAuthConfig(t, config)

	if err := syncBrowserAuth(); err != nil {
		t.Fatal(err)
	}
	if got := chrome.storedToken(origin, config.StorageKey); got != config.Token {
		t.Fatalf("expected token stored after the document committed, got %q", got)
	}
	evaluations := chrome.evaluations()
	if len(evaluations) != 4 {
		t.Fatalf("expected three origin probes then the write, got %#v", evaluations)
	}
	for _, expression := range evaluations[:3] {
		if expression != "location.origin" {
			t.Fatalf("expected origin polling before the write, got %#v", evaluations)
		}
	}
}

// TestSyncBrowserAuthRewritesTokenDroppedByConsumer：写进去的 token 会被消费方删掉——
// 授权页在自动授权失败或拿到 401 时就 localStorage.removeItem。同步侧如果"成功即永久
// 跳过"，删掉之后就再没人补，这台 Chrome 活着的期间用户只能一直手动登录。
func TestSyncBrowserAuthRewritesTokenDroppedByConsumer(t *testing.T) {
	chrome := newFakeChrome(t)
	useFakeChrome(t, chrome)

	origin := "http://host.docker.internal:8020"
	chrome.addTab(origin + "/")
	config := testAuthConfig(origin)
	writeBrowserAuthConfig(t, config)

	if err := syncBrowserAuth(); err != nil {
		t.Fatal(err)
	}
	chrome.forgetToken(origin, config.StorageKey)

	// 刷新间隔内不重写：这段时间的重复写入没有意义，只是噪音。
	if err := syncBrowserAuth(); err != nil {
		t.Fatal(err)
	}
	if got := chrome.storedToken(origin, config.StorageKey); got != "" {
		t.Fatalf("no rewrite expected inside the refresh window, got %q", got)
	}

	ageSyncedOrigins(browserAuthRefreshInterval + time.Second)
	if err := syncBrowserAuth(); err != nil {
		t.Fatal(err)
	}
	if got := chrome.storedToken(origin, config.StorageKey); got != config.Token {
		t.Fatalf("expected the dropped token to be rewritten, got %q", got)
	}
}

// TestSyncBrowserAuthBacksOffBootstrapButNotExistingTab：引导标签失败要退避，否则地址
// 在沙盒里根本不通时每轮 ensureChrome（前端 3s 轮询就会带起来）都白等一次加载超时。
// 但退避只能挡这条贵路径——标签已经开着时的就地写入几乎零成本，而用户的授权页真的
// 打开的那一刻，恰恰可能落在退避窗口里。
func TestSyncBrowserAuthBacksOffBootstrapButNotExistingTab(t *testing.T) {
	chrome := newFakeChrome(t)
	useFakeChrome(t, chrome)

	origin := "http://unreachable.example.com:8020"
	chrome.failOrigin(origin)
	config := testAuthConfig(origin)
	writeBrowserAuthConfig(t, config)

	if err := syncBrowserAuth(); err == nil {
		t.Fatal("expected the failing write to surface as an error")
	}
	if originSynced(origin) {
		t.Fatal("failed write must not be marked synced, otherwise it never retries")
	}
	opened := chrome.newTabsOpened()

	// 退避窗口内不再开引导标签。
	if err := syncBrowserAuth(); err != nil {
		t.Fatalf("backoff round should be a no-op, got %v", err)
	}
	if after := chrome.newTabsOpened(); after != opened {
		t.Fatalf("expected bootstrap backoff, got %d more tabs", after-opened)
	}

	// 但只要该 origin 有标签开着，就地写入不受退避影响。
	chrome.addTab(origin + "/")
	if err := syncBrowserAuth(); err == nil {
		t.Fatal("expected the existing-tab write to be attempted despite the backoff")
	}
}

// TestSyncBrowserAuthKeepsGoingWhenOneOriginFails：配置里通常有两个 origin（沙盒内部
// 地址和用户可见地址），其中一个不通是常态。一个失败不能拖累另一个——#1536 反复踩的
// 就是这一类"一处不成、整轮作废"。
func TestSyncBrowserAuthKeepsGoingWhenOneOriginFails(t *testing.T) {
	chrome := newFakeChrome(t)
	useFakeChrome(t, chrome)

	broken := "http://unreachable.example.com:8020"
	healthy := "http://host.docker.internal:8020"
	chrome.failOrigin(broken)
	config := testAuthConfig(broken, healthy)
	writeBrowserAuthConfig(t, config)

	if err := syncBrowserAuth(); err == nil {
		t.Fatal("expected the failing origin to be reported")
	}
	if got := chrome.storedToken(healthy, config.StorageKey); got != config.Token {
		t.Fatalf("healthy origin must still be written, got %q", got)
	}
	if !originSynced(healthy) || originSynced(broken) {
		t.Fatal("expected only the healthy origin to be marked synced")
	}
}

// TestSyncBrowserAuthKeepsStaleOriginTrackedUntilCleared：一个 origin 从配置里消失时
// 要清掉它残留的 token，但清理只在那个 origin 恰好有标签开着时做——为一个多半已经不
// 可达的旧地址专门开引导标签只会白等超时。清不掉就得继续记在持久化文件里，等它的标签
// 再出现时补清；一旦这里被覆盖丢掉，那份残留 token 就永远没人再去动。
func TestSyncBrowserAuthKeepsStaleOriginTrackedUntilCleared(t *testing.T) {
	chrome := newFakeChrome(t)
	useFakeChrome(t, chrome)

	oldOrigin := "http://host.docker.internal:8020"
	newOrigin := "https://new.example.com:8020"
	oldTab := chrome.addTab(oldOrigin + "/")
	config := testAuthConfig(oldOrigin)
	writeBrowserAuthConfig(t, config)
	if err := syncBrowserAuth(); err != nil {
		t.Fatal(err)
	}

	// 旧 origin 的标签关掉，配置换成新地址：这一轮清不了旧的，但新的照样要写进去。
	chrome.closeTab(oldTab)
	config.URLs = []string{newOrigin}
	writeBrowserAuthConfig(t, config)
	if err := syncBrowserAuth(); err != nil {
		t.Fatal(err)
	}
	if got := chrome.storedToken(newOrigin, config.StorageKey); got != config.Token {
		t.Fatalf("expected token stored for the new origin, got %q", got)
	}
	if got := chrome.storedToken(oldOrigin, config.StorageKey); got != config.Token {
		t.Fatalf("stale token should still be there while no tab is open, got %q", got)
	}
	persisted, err := loadBrowserAuthOrigins()
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := persisted[oldOrigin]; !ok {
		t.Fatalf("stale origin must stay tracked until actually cleared, got %#v", persisted)
	}

	// 旧 origin 的标签又出现了：这一轮补清，并从持久化记录里去掉。
	chrome.addTab(oldOrigin + "/")
	if err := syncBrowserAuth(); err != nil {
		t.Fatal(err)
	}
	if got := chrome.storedToken(oldOrigin, config.StorageKey); got != "" {
		t.Fatalf("expected stale token cleared once its tab reappeared, got %q", got)
	}
	persisted, err = loadBrowserAuthOrigins()
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := persisted[oldOrigin]; ok {
		t.Fatalf("cleared origin should be dropped from the record, got %#v", persisted)
	}
}

// TestBrowserAuthOriginMatchesBrowserForm：目标 origin 要跟页面里 location.origin 的
// 返回值逐字相等，所以得按浏览器的写法归一化——主机名小写、省略默认端口。写错了不会
// 报错，只会让引导标签永远"落不到"目标 origin，看着像网络问题。
func TestBrowserAuthOriginMatchesBrowserForm(t *testing.T) {
	cases := map[string]string{
		"http://Host.Docker.Internal:8020/": "http://host.docker.internal:8020",
		"http://example.com:80/":            "http://example.com",
		"https://example.com:443/":          "https://example.com",
		"https://Example.COM/":              "https://example.com",
		"http://[::1]:8020/":                "http://[::1]:8020",
	}
	for raw, want := range cases {
		parsed, err := normalizeBrowserAuthURL(raw)
		if err != nil {
			t.Fatalf("%s: %v", raw, err)
		}
		if got := browserAuthOrigin(parsed); got != want {
			t.Fatalf("%s: got %q, want %q", raw, got, want)
		}
	}
}
