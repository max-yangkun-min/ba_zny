package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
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

// TestLaunchArgsIgnoresCertificateErrors 守住"自签名 HTTPS 打得开"这条线。
// 少了 --ignore-certificate-errors 不会有任何报错信号：headless_shell 上导航以
// net::ERR_CERT_AUTHORITY_INVALID 结束、标签页停在纯空白，完整版 Chrome 停在
// "Privacy error" 拦截页且无头下没人能点"仍要继续"。私有化部署客户内网大量使用
// 自签名证书，回归掉这行等于内网站点整体打不开。
//
// 四条路径就是 chromeExecutable() 会挑出来的那四种 Playwright 目录布局（arm64 的
// chrome-linux/ 与 amd64 的 *-linux64/），逐条过一遍，确保这个参数不被 launchArgs
// 里任何按可执行文件名分叉的分支漏掉。
func TestLaunchArgsIgnoresCertificateErrors(t *testing.T) {
	for _, exe := range []string{
		"/opt/blade/playwright/chromium_headless_shell-1228/chrome-linux/headless_shell",
		"/opt/blade/playwright/chromium_headless_shell-1228/chrome-headless-shell-linux64/chrome-headless-shell",
		"/opt/blade/playwright/chromium-1228/chrome-linux/chrome",
		"/opt/blade/playwright/chromium-1228/chrome-linux64/chrome",
	} {
		t.Run(filepath.Base(filepath.Dir(exe))+"/"+filepath.Base(exe), func(t *testing.T) {
			args := launchArgs(exe, t.TempDir(), "about:blank#startup-test")
			found := false
			for _, arg := range args {
				if arg == "--ignore-certificate-errors" {
					found = true
					break
				}
			}
			if !found {
				t.Fatalf("launchArgs(%q) 缺少 --ignore-certificate-errors: %v", exe, args)
			}
		})
	}
}

func TestLaunchArgsUsesNeutralStartupPage(t *testing.T) {
	startupURL := "about:blank#startup-test"
	args := launchArgs("/opt/chrome", t.TempDir(), startupURL)
	for _, arg := range args {
		if arg == homeURL() {
			t.Fatalf("Chrome 启动阶段不该创建无会话归属的导航页: %v", args)
		}
	}
	if args[len(args)-1] != startupURL {
		t.Fatalf("Chrome 应使用待 session 认领的中性占位页: %v", args)
	}
}

func TestRememberStartupPageMatchesThisLaunchURL(t *testing.T) {
	oldBase := CDPBase
	t.Cleanup(func() {
		CDPBase = oldBase
		setStartupPage("")
	})
	startupURL := "about:blank#blade-startup-current"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode([]target{
			{ID: "restored-blank", Type: "page", URL: "about:blank"},
			{ID: "current-launch", Type: "page", URL: startupURL},
		})
	}))
	t.Cleanup(srv.Close)
	CDPBase = srv.URL

	rememberStartupPage(startupURL)

	if got := takeStartupPage(); got != "current-launch" {
		t.Fatalf("记录了错误的启动占位页: got=%q want=current-launch", got)
	}
}

func TestStartupPageCanOnlyBeTakenOnce(t *testing.T) {
	setStartupPage("T1")
	t.Cleanup(func() { setStartupPage("") })
	if got := takeStartupPage(); got != "T1" {
		t.Fatalf("takeStartupPage() = %q, want T1", got)
	}
	if got := takeStartupPage(); got != "" {
		t.Fatalf("占位页只能被一个 session 认领，第二次 got=%q", got)
	}
}

func TestLaunchArgsUsesHeadlessShellModeForBothPlaywrightNames(t *testing.T) {
	for _, tt := range []struct {
		exe  string
		want string
	}{
		{"/playwright/chromium_headless_shell-1228/chrome-linux/headless_shell", "--headless"},
		{"/playwright/chromium_headless_shell-1228/chrome-headless-shell-linux64/chrome-headless-shell", "--headless"},
		{"/playwright/chromium-1228/chrome-linux/chrome", "--headless=new"},
	} {
		t.Run(filepath.Base(tt.exe), func(t *testing.T) {
			args := launchArgs(tt.exe, t.TempDir(), "about:blank#startup-test")
			if !slices.Contains(args, tt.want) {
				t.Fatalf("launchArgs(%q) missing %q: %v", tt.exe, tt.want, args)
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
