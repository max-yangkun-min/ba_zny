package main

import (
	"encoding/json"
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

// fakeChrome 是一台够用的假 Chrome：能列标签、能按 CDP 的 PUT /json/new 开标签、
// 能关标签，并在标签的 WebSocket 上应答 Runtime.evaluate。localStorage 用 map 存，
// 按 origin 隔离，这样断言可以直接看"某个 origin 最后到底存了什么"，而不是数 CDP
// 调用条数。
// fakeChrome 只需要装两件事：浏览器级 CDP 端点，以及 Storage.setCookies。
// cookie 是浏览器级状态，注入不碰任何标签页——tabOpens 就是用来钉死这一点的。
type fakeChrome struct {
	server *httptest.Server

	mu       sync.Mutex
	cookies  []map[string]any
	setCalls int
	tabOpens int
	failNext bool
}

func newFakeChrome(t *testing.T) *fakeChrome {
	t.Helper()
	chrome := &fakeChrome{}
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	chrome.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/json/version":
			wsURL := "ws" + strings.TrimPrefix(chrome.server.URL, "http") + "/devtools/browser/x"
			_ = json.NewEncoder(w).Encode(map[string]string{"webSocketDebuggerUrl": wsURL})
		case r.URL.Path == "/json":
			_ = json.NewEncoder(w).Encode([]target{})
		case r.URL.Path == "/json/new":
			chrome.mu.Lock()
			chrome.tabOpens++
			chrome.mu.Unlock()
			_ = json.NewEncoder(w).Encode(target{ID: "tab-1"})
		case strings.HasPrefix(r.URL.Path, "/devtools/browser/"):
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			chrome.serveCDP(conn)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(chrome.server.Close)
	return chrome
}

func (f *fakeChrome) serveCDP(conn *websocket.Conn) {
	for {
		var message map[string]any
		if err := conn.ReadJSON(&message); err != nil {
			return
		}
		method, _ := message["method"].(string)
		if method != "Storage.setCookies" {
			_ = conn.WriteJSON(map[string]any{
				"id":    message["id"],
				"error": map[string]any{"message": "unsupported method: " + method},
			})
			continue
		}
		f.mu.Lock()
		failing := f.failNext
		if !failing {
			f.setCalls++
			f.cookies = nil
			params, _ := message["params"].(map[string]any)
			raw, _ := params["cookies"].([]any)
			for _, item := range raw {
				if cookie, ok := item.(map[string]any); ok {
					f.cookies = append(f.cookies, cookie)
				}
			}
		}
		f.mu.Unlock()
		if failing {
			_ = conn.WriteJSON(map[string]any{
				"id":    message["id"],
				"error": map[string]any{"message": "cookie store unavailable"},
			})
			continue
		}
		_ = conn.WriteJSON(map[string]any{"id": message["id"], "result": map[string]any{}})
	}
}

func (f *fakeChrome) cookieFor(domain string) map[string]any {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, cookie := range f.cookies {
		if got, _ := cookie["domain"].(string); got == domain {
			return cookie
		}
	}
	return nil
}

func (f *fakeChrome) counts() (setCalls, tabOpens int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.setCalls, f.tabOpens
}

func (f *fakeChrome) setFailNext(fail bool) {
	f.mu.Lock()
	f.failNext = fail
	f.mu.Unlock()
}

// useFakeChrome 把全局的 CDP 地址和各处落盘路径指向测试自己的临时环境。
func useFakeChrome(t *testing.T, chrome *fakeChrome) {
	t.Helper()
	oldBase, oldPath, oldOwnersFile := CDPBase, browserAuthPath, ownersFile
	authDir := t.TempDir()
	CDPBase = chrome.server.URL
	browserAuthPath = filepath.Join(authDir, "browser-auth.json")
	ownersFile = filepath.Join(authDir, "tab-sessions.json")
	t.Cleanup(func() {
		CDPBase = oldBase
		browserAuthPath = oldPath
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

func testAuthConfig(urls ...string) browserAuthConfig {
	return browserAuthConfig{
		Token:      "sk-blade-v3-current-user",
		CookieName: "blade_sdk_pat",
		CookiePath: "/api/auth/sdk/",
		URLs:       urls,
	}
}

// TestSyncBrowserAuthWritesCookieWithoutOpeningTabs 钉死这次改动的要点：登录态是
// 浏览器级 cookie，写它不需要任何标签页。历史实现要开一条"引导标签"才写得进
// localStorage，那条路上的时序问题正是沙盒自动登录长期失效的原因。
func TestSyncBrowserAuthWritesCookieWithoutOpeningTabs(t *testing.T) {
	chrome := newFakeChrome(t)
	useFakeChrome(t, chrome)
	config := testAuthConfig("http://host.docker.internal:8020", "https://blade.example.com:8020")
	writeBrowserAuthConfig(t, config)

	if err := syncBrowserAuth(); err != nil {
		t.Fatalf("同步失败: %v", err)
	}

	setCalls, tabOpens := chrome.counts()
	if setCalls != 1 {
		t.Fatalf("期望写一次 cookie，实际 %d 次", setCalls)
	}
	if tabOpens != 0 {
		t.Fatalf("写 cookie 不该开标签，实际开了 %d 个", tabOpens)
	}

	internal := chrome.cookieFor("host.docker.internal")
	if internal == nil {
		t.Fatal("容器内部地址没拿到 cookie")
	}
	if got, _ := internal["value"].(string); got != config.Token {
		t.Fatalf("cookie 值不对: %q", got)
	}
	if got, _ := internal["path"].(string); got != config.CookiePath {
		t.Fatalf("cookie 必须限定在授权页路径下，实际 %q", got)
	}
	if httpOnly, _ := internal["httpOnly"].(bool); !httpOnly {
		t.Fatal("cookie 必须是 httpOnly，否则页面脚本能读到 PAT")
	}
	if secure, _ := internal["secure"].(bool); secure {
		t.Fatal("http 地址不该带 secure")
	}

	visible := chrome.cookieFor("blade.example.com")
	if visible == nil {
		t.Fatal("用户可见地址没拿到 cookie")
	}
	if secure, _ := visible["secure"].(bool); !secure {
		t.Fatal("https 地址必须带 secure")
	}
}

// TestSyncBrowserAuthSkipsRepeatUntilConfigChanges：同一份配置不重复写；配置变了
// （换用户/换地址）或 Chrome 重启后必须重新写进新实例。
func TestSyncBrowserAuthSkipsRepeatUntilConfigChanges(t *testing.T) {
	chrome := newFakeChrome(t)
	useFakeChrome(t, chrome)
	writeBrowserAuthConfig(t, testAuthConfig("http://host.docker.internal:8020"))

	for range 3 {
		if err := syncBrowserAuth(); err != nil {
			t.Fatalf("同步失败: %v", err)
		}
	}
	if setCalls, _ := chrome.counts(); setCalls != 1 {
		t.Fatalf("同一份配置只该写一次，实际 %d 次", setCalls)
	}

	rotated := testAuthConfig("http://host.docker.internal:8020")
	rotated.Token = "sk-blade-v3-rotated"
	writeBrowserAuthConfig(t, rotated)
	if err := syncBrowserAuth(); err != nil {
		t.Fatalf("换 token 后同步失败: %v", err)
	}
	if setCalls, _ := chrome.counts(); setCalls != 2 {
		t.Fatalf("换 token 后应重写，实际写了 %d 次", setCalls)
	}

	// Chrome 重启：同步标记被重置，cookie 要重新写进新实例。
	resetBrowserAuthSync()
	if err := syncBrowserAuth(); err != nil {
		t.Fatalf("重启后同步失败: %v", err)
	}
	if setCalls, _ := chrome.counts(); setCalls != 3 {
		t.Fatalf("Chrome 重启后应重写，实际写了 %d 次", setCalls)
	}
}

// TestSyncBrowserAuthExpiresCookieWhenTokenCleared：token 清空表示退出登录，
// 要写一条已过期的同名 cookie 让浏览器删掉它，而不是留一条空值在那儿。
func TestSyncBrowserAuthExpiresCookieWhenTokenCleared(t *testing.T) {
	chrome := newFakeChrome(t)
	useFakeChrome(t, chrome)
	cleared := testAuthConfig("http://host.docker.internal:8020")
	cleared.Token = ""
	writeBrowserAuthConfig(t, cleared)

	if err := syncBrowserAuth(); err != nil {
		t.Fatalf("清除登录态失败: %v", err)
	}
	cookie := chrome.cookieFor("host.docker.internal")
	if cookie == nil {
		t.Fatal("清除时也要发一条 cookie 指令")
	}
	expires, _ := cookie["expires"].(float64)
	if expires >= float64(time.Now().Unix()) {
		t.Fatalf("清除时 cookie 必须已经过期，实际 expires=%v", expires)
	}
}

// TestSyncBrowserAuthRetriesAfterFailure：写失败不能记成已完成，否则这台 Chrome
// 活着的期间就再也不会重试了。
func TestSyncBrowserAuthRetriesAfterFailure(t *testing.T) {
	chrome := newFakeChrome(t)
	useFakeChrome(t, chrome)
	writeBrowserAuthConfig(t, testAuthConfig("http://host.docker.internal:8020"))

	chrome.setFailNext(true)
	if err := syncBrowserAuth(); err == nil {
		t.Fatal("写入失败时必须返回错误")
	}

	chrome.setFailNext(false)
	if err := syncBrowserAuth(); err != nil {
		t.Fatalf("失败后应能重试成功: %v", err)
	}
	if chrome.cookieFor("host.docker.internal") == nil {
		t.Fatal("重试后 cookie 应该写进去了")
	}
}

func TestSyncBrowserAuthRejectsConfigWithoutCookieFields(t *testing.T) {
	chrome := newFakeChrome(t)
	useFakeChrome(t, chrome)
	config := testAuthConfig("http://host.docker.internal:8020")
	config.CookieName = ""
	writeBrowserAuthConfig(t, config)

	if err := syncBrowserAuth(); err == nil {
		t.Fatal("缺 cookie 名时必须报错，而不是静默写一条没名字的 cookie")
	}
}
