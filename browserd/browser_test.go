package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func readinessServer(t *testing.T, handler http.HandlerFunc) {
	t.Helper()
	oldBase, oldAuth := CDPBase, browserAuthPath
	server := httptest.NewServer(handler)
	CDPBase = server.URL
	browserAuthPath = filepath.Join(t.TempDir(), "missing-auth.json")
	t.Cleanup(func() { server.Close(); CDPBase, browserAuthPath = oldBase, oldAuth })
}

func TestChromeReadinessWaitsForSameEndpoint(t *testing.T) {
	var ready atomic.Bool
	seen := make(chan struct{}, 1)
	readinessServer(t, func(w http.ResponseWriter, r *http.Request) {
		if ready.Load() {
			w.WriteHeader(http.StatusOK)
			return
		}
		w.WriteHeader(http.StatusServiceUnavailable)
		select {
		case seen <- struct{}{}:
		default:
		}
	})
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { _, err := waitChromeReady(ctx, nil); done <- err }()
	select {
	case <-seen:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	ready.Store(true)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestChromeCancelledCallerLeavesSharedStartupAvailable(t *testing.T) {
	cmd := exec.Command("sleep", "30")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	procMu.Lock()
	old, oldPending := chrome, pendingChromeStartup
	startupURL, profile := "about:blank#cancelled-start", t.TempDir()
	chrome = cmd
	pendingChromeStartup = &chromeStartup{cmd: cmd, url: startupURL, profile: profile}
	procMu.Unlock()
	t.Cleanup(func() { procMu.Lock(); chrome = old; pendingChromeStartup = oldPending; procMu.Unlock() })
	statusMu.Lock()
	oldProfile := profileUsed
	statusMu.Unlock()
	t.Cleanup(func() { statusMu.Lock(); profileUsed = oldProfile; statusMu.Unlock(); setStartupPage("") })
	var ready atomic.Bool
	seen := make(chan struct{}, 8)
	readinessServer(t, func(w http.ResponseWriter, r *http.Request) {
		if ready.Load() {
			if r.URL.Path == "/json" {
				_ = json.NewEncoder(w).Encode([]target{{ID: "original-startup-page", Type: "page", URL: startupURL}})
				return
			}
			w.WriteHeader(http.StatusOK)
			return
		}
		w.WriteHeader(http.StatusServiceUnavailable)
		select {
		case seen <- struct{}{}:
		default:
		}
	})
	first, cancel := context.WithCancel(context.Background())
	defer cancel()
	other, stop := context.WithTimeout(context.Background(), 3*time.Second)
	defer stop()
	one, two := make(chan error, 1), make(chan error, 1)
	go func() { one <- ensureChrome(first) }()
	select {
	case <-seen:
	case <-other.Done():
		t.Fatal(other.Err())
	}
	go func() { two <- ensureChrome(other) }()
	cancel()
	if err := <-one; !errors.Is(err, context.Canceled) {
		t.Fatalf("first caller: %v", err)
	}
	ready.Store(true)
	if err := <-two; err != nil {
		t.Fatal(err)
	}
	if err := cmd.Process.Signal(syscall.Signal(0)); err != nil {
		t.Fatalf("cancel killed shared process: %v", err)
	}
	procMu.Lock()
	same := chrome == cmd
	procMu.Unlock()
	if !same {
		t.Fatal("second caller replaced original startup")
	}
	if got := takeStartupPage(); got != "original-startup-page" {
		t.Fatalf("cancelled start lost initial page: %q", got)
	}
	statusMu.Lock()
	gotProfile := profileUsed
	statusMu.Unlock()
	if gotProfile != profile {
		t.Fatalf("cancelled start lost profile: %q", gotProfile)
	}
}

func TestChromeReadinessCancellationInterruptsStalledProbe(t *testing.T) {
	entered, stopped := make(chan struct{}, 1), make(chan struct{}, 1)
	readinessServer(t, func(w http.ResponseWriter, r *http.Request) {
		select {
		case entered <- struct{}{}:
		default:
		}
		<-r.Context().Done()
		select {
		case stopped <- struct{}{}:
		default:
		}
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { _, err := waitChromeReady(ctx, nil); done <- err }()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("probe not started")
	}
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("cancel: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("cancelled probe retained caller")
	}
	select {
	case <-stopped:
	case <-time.After(time.Second):
		t.Fatal("upstream probe was not cancelled")
	}
}

func TestChromeReadinessDetectsReapedProcess(t *testing.T) {
	procMu.Lock()
	old := chrome
	cmd := &exec.Cmd{}
	chrome = cmd
	procMu.Unlock()
	t.Cleanup(func() { procMu.Lock(); chrome = old; procMu.Unlock() })
	seen := make(chan struct{}, 1)
	readinessServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
		select {
		case seen <- struct{}{}:
		default:
		}
	})
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	type result struct {
		exited bool
		err    error
	}
	done := make(chan result, 1)
	go func() { exited, err := waitChromeReady(ctx, cmd); done <- result{exited, err} }()
	select {
	case <-seen:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	procMu.Lock()
	chrome = nil
	procMu.Unlock()
	got := <-done
	if !got.exited || got.err == nil || errors.Is(got.err, context.DeadlineExceeded) {
		t.Fatalf("exit: %+v", got)
	}
}

func TestChromeQueuedCallerCanCancel(t *testing.T) {
	seen := make(chan struct{}, 1)
	readinessServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
		select {
		case seen <- struct{}{}:
		default:
		}
	})
	launchMu.Lock()
	defer launchMu.Unlock()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- ensureChrome(ctx) }()
	select {
	case <-seen:
	case <-time.After(3 * time.Second):
		t.Fatal("probe not started")
	}
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("cancel: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("queued caller ignored cancellation")
	}
}

func TestChromeDoesNotReplaceAcceptingUnreadyEndpoint(t *testing.T) {
	oldProfile, oldPIDFile, oldLaunch := profileDir, chromePidFile, lastLaunch
	procMu.Lock()
	old := chrome
	chrome = nil
	procMu.Unlock()
	lastLaunch = time.Time{}
	profileDir, chromePidFile = t.TempDir(), filepath.Join(t.TempDir(), "chrome.pid")
	t.Cleanup(func() {
		profileDir, chromePidFile, lastLaunch = oldProfile, oldPIDFile, oldLaunch
		procMu.Lock()
		chrome = old
		procMu.Unlock()
	})
	marker := filepath.Join(t.TempDir(), "unexpected-launch")
	script := filepath.Join(t.TempDir(), "fake-chrome")
	if err := os.WriteFile(script, []byte("#!/bin/sh\ntouch '"+marker+"'\nexit 1\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CHROME_BIN", script)
	var ready atomic.Bool
	seen := make(chan struct{}, 8)
	readinessServer(t, func(w http.ResponseWriter, r *http.Request) {
		if ready.Load() {
			w.WriteHeader(http.StatusOK)
			return
		}
		w.WriteHeader(http.StatusServiceUnavailable)
		select {
		case seen <- struct{}{}:
		default:
		}
	})
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- ensureChrome(ctx) }()
	for i := 0; i < 2; i++ {
		select {
		case <-seen:
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	ready.Store(true)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("launched competing Chrome: %v", err)
	}
}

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
			name:     "arm64 headless shell（旧版 chrome-linux）",
			relative: "chromium_headless_shell-1228/chrome-linux/headless_shell",
		},
		{
			name:     "arm64 headless shell（chrome-headless-shell-linux-arm64）",
			relative: "chromium_headless_shell-1243/chrome-headless-shell-linux-arm64/chrome-headless-shell",
		},
		{
			name:     "amd64 headless shell",
			relative: "chromium_headless_shell-1228/chrome-headless-shell-linux64/chrome-headless-shell",
		},
		{
			name:     "arm64 chromium（旧版 chrome-linux）",
			relative: "chromium-1228/chrome-linux/chrome",
		},
		{
			name:     "arm64 chromium（chrome-linux-arm64）",
			relative: "chromium-1243/chrome-linux-arm64/chrome",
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
// 注释不可再断言"arm64 一定是 chrome-linux/"——那正是让候选列表漏掉
// chrome-linux-arm64/ 的错误假设。这里只保留"覆盖多种真实布局"这个意思。
//
// 路径集覆盖 chromeExecutable() 会挑出来的各代 Playwright 目录布局，逐条过一遍，
// 确保这个参数不被 launchArgs 里任何按可执行文件名分叉的分支漏掉。
func TestLaunchArgsIgnoresCertificateErrors(t *testing.T) {
	for _, exe := range []string{
		"/opt/blade/playwright/chromium_headless_shell-1228/chrome-linux/headless_shell",
		"/opt/blade/playwright/chromium_headless_shell-1243/chrome-headless-shell-linux-arm64/chrome-headless-shell",
		"/opt/blade/playwright/chromium_headless_shell-1228/chrome-headless-shell-linux64/chrome-headless-shell",
		"/opt/blade/playwright/chromium-1228/chrome-linux/chrome",
		"/opt/blade/playwright/chromium-1243/chrome-linux-arm64/chrome",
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

func TestFindStartupPageMatchesThisLaunchURL(t *testing.T) {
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

	got, err := findStartupPage(context.Background(), startupURL)
	if err != nil {
		t.Fatal(err)
	}
	if got != "current-launch" {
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
	got := newTabURL("http://localhost:5173/#/settings")

	if strings.Contains(got, "#") {
		t.Fatalf("newTabURL 结果里不该出现裸 #（必须转义），got=%q", got)
	}
	if !strings.Contains(got, url.QueryEscape("http://localhost:5173/#/settings")) {
		t.Fatalf("newTabURL 应包含转义后的完整目标 URL（含 fragment），got=%q", got)
	}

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
