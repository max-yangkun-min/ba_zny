package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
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

func TestSyncBrowserAuthUsesOriginStorageAndClearsStaleOrigins(t *testing.T) {
	var mu sync.Mutex
	var calls []map[string]any
	// updateBrowserAuthStorage 现在只对"真的有标签打开在目标 origin 上"才发 CDP 调用
	// （见 findTabForOrigin），所以这台 mock Chrome 的标签得把 URL 设成跟测试当前断言
	// 的 origin 一致，才能让同步逻辑找到它们；origin 切换时测试会跟着更新这份列表。
	// 支持多个标签同时存在，好覆盖"旧 origin 的标签还开着、同时新 origin 的标签也已
	// 打开"这种真实场景（清理旧的 + 写入新的要在同一轮 syncBrowserAuth 里都发生）。
	pageURLs := []string{"http://host.docker.internal:8020/"}
	setPageURLs := func(us ...string) {
		mu.Lock()
		pageURLs = us
		mu.Unlock()
	}
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/json":
			mu.Lock()
			urls := append([]string(nil), pageURLs...)
			mu.Unlock()
			pages := make([]target, len(urls))
			for i, u := range urls {
				id := fmt.Sprintf("T%d", i+1)
				pages[i] = target{
					ID:                   id,
					Type:                 "page",
					URL:                  u,
					WebSocketDebuggerURL: "ws://" + r.Host + "/devtools/page/" + id,
				}
			}
			_ = json.NewEncoder(w).Encode(pages)
		case strings.HasPrefix(r.URL.Path, "/devtools/page/"):
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			for {
				var message map[string]any
				if err := conn.ReadJSON(&message); err != nil {
					return
				}
				mu.Lock()
				calls = append(calls, message)
				mu.Unlock()
				_ = conn.WriteJSON(map[string]any{
					"id":     message["id"],
					"result": map[string]any{"success": true},
				})
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	oldBase, oldPath, oldOriginsPath := CDPBase, browserAuthPath, browserAuthOriginsPath
	authDir := t.TempDir()
	CDPBase = server.URL
	browserAuthPath = filepath.Join(authDir, "browser-auth.json")
	browserAuthOriginsPath = filepath.Join(authDir, "browser-auth-origins.json")
	t.Cleanup(func() {
		CDPBase = oldBase
		browserAuthPath = oldPath
		browserAuthOriginsPath = oldOriginsPath
		resetBrowserAuthSync()
	})
	config := browserAuthConfig{
		Token:      "sk-blade-v3-current-user",
		StorageKey: "blade-sandbox-auth-token",
		URLs:       []string{"http://host.docker.internal:8020"},
	}
	raw, _ := json.Marshal(config)
	if err := os.WriteFile(browserAuthPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}

	resetBrowserAuthSync()
	if err := syncBrowserAuth(); err != nil {
		t.Fatal(err)
	}
	if err := syncBrowserAuth(); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	if len(calls) != 1 {
		t.Fatalf("expected one deduplicated CDP call, got %d", len(calls))
	}
	mu.Unlock()

	// Chrome 重启会重置同步标记，同一份持久配置必须再次写入新实例。
	resetBrowserAuthSync()
	if err := syncBrowserAuth(); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	gotCalls := append([]map[string]any(nil), calls...)
	mu.Unlock()
	if len(gotCalls) != 2 {
		t.Fatalf("expected storage reinjection after restart, got %d calls", len(gotCalls))
	}
	if gotCalls[0]["method"] != "DOMStorage.setDOMStorageItem" {
		t.Fatalf("unexpected CDP method: %v", gotCalls[0]["method"])
	}
	params := gotCalls[0]["params"].(map[string]any)
	storageID := params["storageId"].(map[string]any)
	if params["key"] != config.StorageKey || params["value"] != config.Token ||
		storageID["securityOrigin"] != config.URLs[0] || storageID["isLocalStorage"] != true {
		t.Fatalf("unexpected storage params: %#v", params)
	}

	// Origin 变化时先清理旧 Origin，再为新 Origin 写入，历史记录随之更新。两个 origin
	// 对应的标签都得开着（现实中常见：旧标签还没关，新标签已经导航过去），否则
	// findTabForOrigin 找不到标签、这一步会被跳过而不是清理/写入。
	oldOrigin := config.URLs[0]
	config.URLs = []string{"https://new.example.com:8020"}
	raw, _ = json.Marshal(config)
	if err := os.WriteFile(browserAuthPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	setPageURLs(oldOrigin+"/", "https://new.example.com:8020/")
	if err := syncBrowserAuth(); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	gotCalls = append([]map[string]any(nil), calls...)
	mu.Unlock()
	if len(gotCalls) != 4 {
		t.Fatalf("expected stale-origin removal and new-origin write, got %d calls", len(gotCalls))
	}
	if gotCalls[2]["method"] != "DOMStorage.removeDOMStorageItem" {
		t.Fatalf("unexpected stale-origin method: %v", gotCalls[2]["method"])
	}
	staleStorageID := gotCalls[2]["params"].(map[string]any)["storageId"].(map[string]any)
	if staleStorageID["securityOrigin"] != oldOrigin {
		t.Fatalf("unexpected stale origin: %#v", staleStorageID)
	}
	if gotCalls[3]["method"] != "DOMStorage.setDOMStorageItem" {
		t.Fatalf("unexpected new-origin method: %v", gotCalls[3]["method"])
	}

	// Token 消失时持久配置改为清除指令，Origin 存储中的旧值不得保留。
	config.Token = ""
	raw, _ = json.Marshal(config)
	if err := os.WriteFile(browserAuthPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := syncBrowserAuth(); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	gotCalls = append([]map[string]any(nil), calls...)
	mu.Unlock()
	if len(gotCalls) != 5 {
		t.Fatalf("expected storage removal after token disappears, got %d calls", len(gotCalls))
	}
	if gotCalls[4]["method"] != "DOMStorage.removeDOMStorageItem" {
		t.Fatalf("unexpected clear method: %v", gotCalls[4]["method"])
	}
	clearParams := gotCalls[4]["params"].(map[string]any)
	clearStorageID := clearParams["storageId"].(map[string]any)
	if clearParams["key"] != config.StorageKey ||
		clearStorageID["securityOrigin"] != config.URLs[0] {
		t.Fatalf("unexpected clear params: %#v", clearParams)
	}
}

// TestSyncBrowserAuthAfterNavigateNoOpWithoutConfig 覆盖零开销这条：没配置浏览器
// 认证同步（绝大多数场景），或者这次导航去的 origin 压根不在配置里（普通网页导航）时，
// currentBrowserAuthOrigins 判断"跟同步无关"就该立即返回，不会傻等到 2s 超时。
func TestSyncBrowserAuthAfterNavigateNoOpWithoutConfig(t *testing.T) {
	oldPath := browserAuthPath
	browserAuthPath = filepath.Join(t.TempDir(), "does-not-exist.json")
	t.Cleanup(func() { browserAuthPath = oldPath })

	start := time.Now()
	syncBrowserAuthAfterNavigate("http://host.docker.internal:8020")
	if elapsed := time.Since(start); elapsed > 200*time.Millisecond {
		t.Fatalf("expected immediate return when no auth config exists, took %v", elapsed)
	}
}

// TestSyncBrowserAuthAfterNavigateRetriesUntilTabAppears 覆盖 Codex review（PR
// #1536）第二轮抓到的问题：Page.navigate 只确认导航已发起，标签立即同步一次基本
// 还是会落空。这里模拟"导航还在路上，标签延迟一小会儿才真正出现在 /json 里"，
// 断言 syncBrowserAuthAfterNavigate 会重试到命中为止，而不是第一次没找到就放弃。
func TestSyncBrowserAuthAfterNavigateRetriesUntilTabAppears(t *testing.T) {
	var mu sync.Mutex
	var calls []map[string]any
	pageURLs := []string{} // 一开始没有任何标签——模拟导航还没提交
	setPageURLs := func(us ...string) {
		mu.Lock()
		pageURLs = us
		mu.Unlock()
	}
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/json":
			mu.Lock()
			urls := append([]string(nil), pageURLs...)
			mu.Unlock()
			pages := make([]target, len(urls))
			for i, u := range urls {
				id := fmt.Sprintf("T%d", i+1)
				pages[i] = target{
					ID:                   id,
					Type:                 "page",
					URL:                  u,
					WebSocketDebuggerURL: "ws://" + r.Host + "/devtools/page/" + id,
				}
			}
			_ = json.NewEncoder(w).Encode(pages)
		case strings.HasPrefix(r.URL.Path, "/devtools/page/"):
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			for {
				var message map[string]any
				if err := conn.ReadJSON(&message); err != nil {
					return
				}
				mu.Lock()
				calls = append(calls, message)
				mu.Unlock()
				_ = conn.WriteJSON(map[string]any{
					"id":     message["id"],
					"result": map[string]any{"success": true},
				})
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	oldBase, oldPath, oldOriginsPath := CDPBase, browserAuthPath, browserAuthOriginsPath
	authDir := t.TempDir()
	CDPBase = server.URL
	browserAuthPath = filepath.Join(authDir, "browser-auth.json")
	browserAuthOriginsPath = filepath.Join(authDir, "browser-auth-origins.json")
	t.Cleanup(func() {
		CDPBase = oldBase
		browserAuthPath = oldPath
		browserAuthOriginsPath = oldOriginsPath
		resetBrowserAuthSync()
	})

	origin := "http://host.docker.internal:8020"
	config := browserAuthConfig{
		Token:      "sk-blade-v3-current-user",
		StorageKey: "blade-sandbox-auth-token",
		URLs:       []string{origin},
	}
	raw, _ := json.Marshal(config)
	if err := os.WriteFile(browserAuthPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	resetBrowserAuthSync()

	// 150ms 后标签才真正出现在 /json 里——模拟 Page.navigate 返回时新文档还没 commit。
	go func() {
		time.Sleep(150 * time.Millisecond)
		setPageURLs(origin + "/")
	}()

	start := time.Now()
	syncBrowserAuthAfterNavigate(origin)
	elapsed := time.Since(start)

	browserAuthMu.Lock()
	_, synced := browserAuthSyncedOrigins[origin]
	browserAuthMu.Unlock()
	if !synced {
		t.Fatalf("expected sync to succeed once the tab appeared (elapsed=%v)", elapsed)
	}
	if elapsed >= 2*time.Second {
		t.Fatalf("expected early return once matched instead of waiting out the full timeout, took %v", elapsed)
	}
	mu.Lock()
	gotCalls := len(calls)
	mu.Unlock()
	if gotCalls == 0 {
		t.Fatalf("expected at least one DOMStorage.setDOMStorageItem call once the tab appeared")
	}
}

// TestSyncBrowserAuthSkipsAlreadySyncedOriginOnRetry 覆盖 Codex review（PR #1536）
// 第三轮抓到的问题：配置里有两个 origin，只有一个当时有标签打开。旧实现用一个全局
// bool 记"是否全部 origin 都同步完"，只要有一个 origin 一直没标签，这个 bool 就永远
// 是 false，导致已经成功的那个 origin 每次调用都被重新写一次 CDP，纯属浪费。
// 断言：第一次调用后，已有标签的 origin 收到一次写入；第二次调用（origin B 依然没
// 标签）后，origin A 不应该再收到任何新的 CDP 调用——它已经同步过了，应该被跳过。
func TestSyncBrowserAuthSkipsAlreadySyncedOriginOnRetry(t *testing.T) {
	var mu sync.Mutex
	var calls []map[string]any
	originA := "http://a.example.com:8020"
	pageURLs := []string{originA + "/"} // 只有 origin A 有标签，origin B 从头到尾都没有
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/json":
			mu.Lock()
			urls := append([]string(nil), pageURLs...)
			mu.Unlock()
			pages := make([]target, len(urls))
			for i, u := range urls {
				id := fmt.Sprintf("T%d", i+1)
				pages[i] = target{
					ID:                   id,
					Type:                 "page",
					URL:                  u,
					WebSocketDebuggerURL: "ws://" + r.Host + "/devtools/page/" + id,
				}
			}
			_ = json.NewEncoder(w).Encode(pages)
		case strings.HasPrefix(r.URL.Path, "/devtools/page/"):
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			for {
				var message map[string]any
				if err := conn.ReadJSON(&message); err != nil {
					return
				}
				mu.Lock()
				calls = append(calls, message)
				mu.Unlock()
				_ = conn.WriteJSON(map[string]any{
					"id":     message["id"],
					"result": map[string]any{"success": true},
				})
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	oldBase, oldPath, oldOriginsPath := CDPBase, browserAuthPath, browserAuthOriginsPath
	authDir := t.TempDir()
	CDPBase = server.URL
	browserAuthPath = filepath.Join(authDir, "browser-auth.json")
	browserAuthOriginsPath = filepath.Join(authDir, "browser-auth-origins.json")
	t.Cleanup(func() {
		CDPBase = oldBase
		browserAuthPath = oldPath
		browserAuthOriginsPath = oldOriginsPath
		resetBrowserAuthSync()
	})

	originB := "https://b.example.com:8020"
	config := browserAuthConfig{
		Token:      "sk-blade-v3-current-user",
		StorageKey: "blade-sandbox-auth-token",
		URLs:       []string{originA, originB},
	}
	raw, _ := json.Marshal(config)
	if err := os.WriteFile(browserAuthPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	resetBrowserAuthSync()

	if err := syncBrowserAuth(); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	afterFirst := len(calls)
	mu.Unlock()
	if afterFirst != 1 {
		t.Fatalf("expected exactly one write for origin A on the first call, got %d", afterFirst)
	}
	browserAuthMu.Lock()
	_, aDone := browserAuthSyncedOrigins[originA]
	_, bDone := browserAuthSyncedOrigins[originB]
	browserAuthMu.Unlock()
	if !aDone {
		t.Fatalf("expected origin A to be marked synced after its tab was found")
	}
	if bDone {
		t.Fatalf("origin B has no tab open, must not be marked synced")
	}

	if err := syncBrowserAuth(); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	afterSecond := len(calls)
	mu.Unlock()
	if afterSecond != afterFirst {
		t.Fatalf("origin A was already synced, expected no new CDP calls on retry, got %d new calls",
			afterSecond-afterFirst)
	}
}

// TestSyncBrowserAuthKeepsStaleOriginTrackedWhenNoTabOpen 覆盖 Codex review（PR
// #1536）抓到的问题：一个 origin 从配置里消失时，如果当时没有标签开在那个 origin
// 上，清理会被跳过（findTabForOrigin 找不到标签）——但 Chrome profile 的
// localStorage 不随标签关闭而消失，这个 origin 必须继续留在持久化文件里，等哪次
// 真找到标签、清理成功了才能移除；不能因为这一轮没清成就把它从记录里彻底丢掉，
// 否则那个残留的旧 token 永远没人再去清。
func TestSyncBrowserAuthKeepsStaleOriginTrackedWhenNoTabOpen(t *testing.T) {
	var mu sync.Mutex
	var calls []map[string]any
	pageURLs := []string{"http://host.docker.internal:8020/"}
	setPageURLs := func(us ...string) {
		mu.Lock()
		pageURLs = us
		mu.Unlock()
	}
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/json":
			mu.Lock()
			urls := append([]string(nil), pageURLs...)
			mu.Unlock()
			pages := make([]target, len(urls))
			for i, u := range urls {
				id := fmt.Sprintf("T%d", i+1)
				pages[i] = target{
					ID:                   id,
					Type:                 "page",
					URL:                  u,
					WebSocketDebuggerURL: "ws://" + r.Host + "/devtools/page/" + id,
				}
			}
			_ = json.NewEncoder(w).Encode(pages)
		case strings.HasPrefix(r.URL.Path, "/devtools/page/"):
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			for {
				var message map[string]any
				if err := conn.ReadJSON(&message); err != nil {
					return
				}
				mu.Lock()
				calls = append(calls, message)
				mu.Unlock()
				_ = conn.WriteJSON(map[string]any{
					"id":     message["id"],
					"result": map[string]any{"success": true},
				})
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	oldBase, oldPath, oldOriginsPath := CDPBase, browserAuthPath, browserAuthOriginsPath
	authDir := t.TempDir()
	CDPBase = server.URL
	browserAuthPath = filepath.Join(authDir, "browser-auth.json")
	browserAuthOriginsPath = filepath.Join(authDir, "browser-auth-origins.json")
	t.Cleanup(func() {
		CDPBase = oldBase
		browserAuthPath = oldPath
		browserAuthOriginsPath = oldOriginsPath
		resetBrowserAuthSync()
	})

	oldOrigin := "http://host.docker.internal:8020"
	config := browserAuthConfig{
		Token:      "sk-blade-v3-current-user",
		StorageKey: "blade-sandbox-auth-token",
		URLs:       []string{oldOrigin},
	}
	raw, _ := json.Marshal(config)
	if err := os.WriteFile(browserAuthPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	resetBrowserAuthSync()
	if err := syncBrowserAuth(); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	if len(calls) != 1 {
		t.Fatalf("expected initial write, got %d calls", len(calls))
	}
	mu.Unlock()

	// origin 换掉，且换掉之后唯一开着的标签只在新 origin 上——旧 origin 一个标签
	// 都没有，清理没法真的发生。
	newOrigin := "https://new.example.com:8020"
	config.URLs = []string{newOrigin}
	raw, _ = json.Marshal(config)
	if err := os.WriteFile(browserAuthPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	setPageURLs(newOrigin + "/")
	if err := syncBrowserAuth(); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	gotCalls := append([]map[string]any(nil), calls...)
	mu.Unlock()
	if len(gotCalls) != 2 {
		t.Fatalf("expected only the new-origin write (stale cleanup skipped), got %d calls", len(gotCalls))
	}
	if gotCalls[1]["method"] != "DOMStorage.setDOMStorageItem" {
		t.Fatalf("unexpected method for new origin: %v", gotCalls[1]["method"])
	}

	// 关键断言：旧 origin 没能力清理，但必须仍然留在持久化文件里，不能被
	// saveBrowserAuthOrigins 悄悄冲掉。
	persisted, err := loadBrowserAuthOrigins()
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := persisted[oldOrigin]; !ok {
		t.Fatalf("stale origin %q must stay tracked until actually cleared, got %#v", oldOrigin, persisted)
	}
	if _, ok := persisted[newOrigin]; !ok {
		t.Fatalf("current origin %q must be tracked, got %#v", newOrigin, persisted)
	}

	// 旧标签终于打开了：这一轮应该把残留的旧 origin 真正清掉，并从持久化文件移除。
	// newOrigin 在上一轮已经同步成功过了（进了 browserAuthSyncedOrigins），这一轮
	// 不应该再对它重复发 CDP 调用——只有这一次新增的 oldOrigin 清理调用，总共 3 次
	// （不是 4 次：如果这里退回到 4，说明"已同步的 origin 不该被重复调用"这个修复
	// 又失效了，见 Codex review #1536 第三轮）。
	setPageURLs(oldOrigin+"/", newOrigin+"/")
	if err := syncBrowserAuth(); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	gotCalls = append([]map[string]any(nil), calls...)
	mu.Unlock()
	if len(gotCalls) != 3 {
		t.Fatalf("expected only the stale-origin cleanup (newOrigin already synced, must not be re-sent), got %d calls", len(gotCalls))
	}
	foundRemoval := false
	for _, c := range gotCalls[2:] {
		if c["method"] != "DOMStorage.removeDOMStorageItem" {
			continue
		}
		sid := c["params"].(map[string]any)["storageId"].(map[string]any)
		if sid["securityOrigin"] == oldOrigin {
			foundRemoval = true
		}
	}
	if !foundRemoval {
		t.Fatalf("expected a DOMStorage.removeDOMStorageItem for %q once its tab reappeared, got %#v", oldOrigin, gotCalls[2:])
	}
	persisted, err = loadBrowserAuthOrigins()
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := persisted[oldOrigin]; ok {
		t.Fatalf("stale origin %q should be dropped once cleanup actually succeeded, got %#v", oldOrigin, persisted)
	}
}
