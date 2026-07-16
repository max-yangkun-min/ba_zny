package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestLoadOrCreateTokenPersists(t *testing.T) {
	orig := tokenFile
	tokenFile = filepath.Join(t.TempDir(), "sub", "token")
	defer func() { tokenFile = orig }()

	first := loadOrCreateToken()
	if len(first) != 32 {
		t.Fatalf("token 长度应为 32 hex，得到 %q", first)
	}
	if second := loadOrCreateToken(); second != first {
		t.Fatalf("二次读取应复用落盘 token：%q != %q", second, first)
	}
	info, err := os.Stat(tokenFile)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("token 文件权限应为 0600，得到 %v", info.Mode().Perm())
	}
}

func TestRequireAuth(t *testing.T) {
	ok := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	h := requireAuth("secret", ok)

	cases := []struct {
		name       string
		remoteAddr string
		header     string
		query      string
		want       int
	}{
		{"loopback 免 token", "127.0.0.1:5555", "", "", http.StatusOK},
		{"loopback IPv6 免 token", "[::1]:5555", "", "", http.StatusOK},
		{"bridge 无 token 拒绝", "172.17.0.5:5555", "", "", http.StatusForbidden},
		{"bridge 错 token 拒绝", "172.17.0.5:5555", "wrong", "", http.StatusForbidden},
		{"bridge header token 放行", "172.17.0.5:5555", "secret", "", http.StatusOK},
		{"bridge query token 放行", "172.17.0.5:5555", "", "secret", http.StatusOK},
		{"宿主网关同样要 token", "172.17.0.1:5555", "", "", http.StatusForbidden},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			url := "/tabs"
			if c.query != "" {
				url += "?token=" + c.query
			}
			req := httptest.NewRequest(http.MethodGet, url, nil)
			req.RemoteAddr = c.remoteAddr
			if c.header != "" {
				req.Header.Set("X-Browserd-Token", c.header)
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != c.want {
				t.Fatalf("期望 %d，得到 %d", c.want, rec.Code)
			}
		})
	}
}

func TestRequireAuthRejectsBrowserOriginatedLoopback(t *testing.T) {
	ok := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	h := requireAuth("secret", ok)

	cases := []struct {
		name    string
		headers map[string]string
		want    int
	}{
		{"loopback CLI（无浏览器头）放行", nil, http.StatusOK},
		{"loopback 直接导航 Sec-Fetch-Site=none 放行", map[string]string{"Sec-Fetch-Site": "none"}, http.StatusOK},
		{"loopback 网页跨源 POST 带 Origin 拒绝", map[string]string{"Origin": "https://evil.example"}, http.StatusForbidden},
		{"loopback 网页 fetch Sec-Fetch-Site=cross-site 拒绝", map[string]string{"Sec-Fetch-Site": "cross-site"}, http.StatusForbidden},
		{"loopback 网页请求带正确 token 放行", map[string]string{"Origin": "https://evil.example", "X-Browserd-Token": "secret"}, http.StatusOK},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "/tabs", nil)
			req.RemoteAddr = "127.0.0.1:5555"
			for k, v := range c.headers {
				req.Header.Set(k, v)
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != c.want {
				t.Fatalf("期望 %d，得到 %d", c.want, rec.Code)
			}
		})
	}
}
