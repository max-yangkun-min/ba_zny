package main

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// fakeCDPUnreachable 起一个真实的 httptest server 让 CDPBase 指过去，/json 故意
// 答一段非法内容——用来稳定触发 listPagesOK() 的失败路径，不依赖"猜一个应该
// 没人监听的固定端口"这种运气。固定端口号有风险：开发机/CI worker 上一旦真有
// 什么东西监听在那个端口，测试要么等 cdpHTTP 超时、要么走错分支（因为 /json
// 不报错了，只是答的不是预期内容）。
func fakeCDPUnreachable(t *testing.T) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte("not json"))
	}))
	t.Cleanup(srv.Close)
	return srv.URL
}

func TestChromeExecutableFindsPlaywrightChromiumLayouts(t *testing.T) {
	t.Setenv("CHROME_BIN", "")
	t.Setenv("PATH", "")

	tests := []struct {
		name     string
		relative string
	}{
		{
			name:     "arm64 headless shell",
			relative: "chromium_headless_shell-1228/chrome-linux/headless_shell",
		},
		{
			name:     "amd64 headless shell",
			relative: "chromium_headless_shell-1228/chrome-headless-shell-linux64/chrome-headless-shell",
		},
		{
			name:     "arm64 chromium",
			relative: "chromium-1228/chrome-linux/chrome",
		},
		{
			name:     "amd64 chromium",
			relative: "chromium-1228/chrome-linux64/chrome",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("PLAYWRIGHT_BROWSERS_PATH", root)
			want := filepath.Join(root, filepath.FromSlash(tt.relative))
			if err := os.MkdirAll(filepath.Dir(want), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(want, []byte("browser"), 0o755); err != nil {
				t.Fatal(err)
			}

			if got := chromeExecutable(); got != want {
				t.Fatalf("chromeExecutable() = %q, want %q", got, want)
			}
		})
	}
}

func TestNewTabURLEscapesFragment(t *testing.T) {
	// 回归测试：直接拼接 rawURL（不转义）会让 Go 把 # 之后的部分当成本次
	// HTTP 请求自身的 fragment 处理掉，永远不会出现在发给 Chrome 的请求里——
	// hash 路由类 SPA 打开新标签会丢了 # 后面的路由。
	got := newTabURL("http://localhost:5173/#/settings")

	if strings.Contains(got, "#") {
		t.Fatalf("newTabURL 结果里不该出现裸 #（必须转义），got=%q", got)
	}
	if !strings.Contains(got, url.QueryEscape("http://localhost:5173/#/settings")) {
		t.Fatalf("newTabURL 应包含转义后的完整目标 URL（含 fragment），got=%q", got)
	}

	// 转义后的 query 部分本身要能被标准库正确解析、还原出原始 URL——
	// 端到端确认这条路径真的"可逆"，不是只看起来没有裸 #。
	parsed, err := url.Parse(got)
	if err != nil {
		t.Fatalf("newTabURL 结果不是合法 URL: %v", err)
	}
	decoded, err := url.QueryUnescape(parsed.RawQuery)
	if err != nil {
		t.Fatalf("query 部分解不回原始 URL: %v", err)
	}
	if decoded != "http://localhost:5173/#/settings" {
		t.Fatalf("还原出的目标 URL 不对: got=%q want=%q", decoded, "http://localhost:5173/#/settings")
	}
}

func TestNewTabURLEmptyRawURL(t *testing.T) {
	got := newTabURL("")
	if strings.Contains(got, "?") {
		t.Fatalf("空 URL 不该带 query，got=%q", got)
	}
	if !strings.HasSuffix(got, "/json/new") {
		t.Fatalf("空 URL 应该就是裸的 /json/new，got=%q", got)
	}
}
