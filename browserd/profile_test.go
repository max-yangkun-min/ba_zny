package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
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
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/json":
			_ = json.NewEncoder(w).Encode([]target{{
				ID:                   "T1",
				Type:                 "page",
				WebSocketDebuggerURL: "ws://" + r.Host + "/devtools/page/T1",
			}})
		case "/devtools/page/T1":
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

	// Origin 变化时先清理旧 Origin，再为新 Origin 写入，历史记录随之更新。
	oldOrigin := config.URLs[0]
	config.URLs = []string{"https://new.example.com:8020"}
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
