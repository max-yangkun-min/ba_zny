package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
)

// CDPBase 是 Chrome 远程调试根地址，沙盒内固定本机端口。
var CDPBase = envOr("BLADE_CHROME_CDP", "http://127.0.0.1:9222")

var cdpHTTP = &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}

var cdpDialer = &websocket.Dialer{HandshakeTimeout: 10 * time.Second}

type chromeStartup struct {
	cmd     *exec.Cmd
	profile string
	url     string
}

var (
	pendingChromeStartup *chromeStartup // guarded by procMu; completed under launchMu
	procMu               sync.Mutex
	chrome               *exec.Cmd

	chromePgid int

	launchMu   sync.Mutex
	lastLaunch time.Time

	oomBackoffUntil time.Time

	statusMu    sync.Mutex
	lastErr     string
	profileWarn string
	profileUsed string
)

func setLastErr(s string) { statusMu.Lock(); lastErr = s; statusMu.Unlock() }

func setProfileWarn(s string) { statusMu.Lock(); profileWarn = s; statusMu.Unlock() }

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func cdpPort() int {
	i := strings.LastIndex(CDPBase, ":")
	if i >= 0 {
		if n, err := strconv.Atoi(CDPBase[i+1:]); err == nil {
			return n
		}
	}
	return 9222
}

func chromeExecutable() string {
	if v := os.Getenv("CHROME_BIN"); v != "" {
		if _, err := os.Stat(v); err == nil {
			return v
		}
	}
	playwrightRoot := envOr("PLAYWRIGHT_BROWSERS_PATH", "/opt/blade/playwright")
	// Playwright 解包出来的子目录名随架构和版本变：amd64 是 chrome-linux64/、
	// chrome-headless-shell-linux64/，arm64 旧版是 chrome-linux/，新版改成带
	// 架构后缀的 chrome-linux-arm64/、chrome-headless-shell-linux-arm64/。
	// 只列某一代命名的话，另一种架构/版本上四条会全部落空，而镜像里 chromium
	// 不在 PATH 上（由 playwright install 装进 playwrightRoot），最终只能报
	// "找不到 Chrome 可执行文件"。这里只固定外层 media 目录，内层子目录用 */ 通配，
	// 不再把某一种命名写死。
	for _, pattern := range []string{
		filepath.Join(playwrightRoot, "chromium_headless_shell-*", "*", "headless_shell"),
		filepath.Join(playwrightRoot, "chromium_headless_shell-*", "*", "chrome-headless-shell"),
		filepath.Join(playwrightRoot, "chromium-*", "*", "chrome"),
	} {
		if m, _ := filepath.Glob(pattern); len(m) > 0 {
			sort.Strings(m)
			return m[len(m)-1]
		}
	}
	for _, name := range []string{"chromium", "chromium-browser", "google-chrome"} {
		if p, err := exec.LookPath(name); err == nil {
			return p
		}
	}
	return ""
}

type target struct {
	ID                   string `json:"id"`
	Type                 string `json:"type"`
	Title                string `json:"title"`
	URL                  string `json:"url"`
	WebSocketDebuggerURL string `json:"webSocketDebuggerUrl"`
}

var browserAuthPath = "/root/.blade/browser-auth.json"

type browserAuthConfig struct {
	Token      string   `json:"token"`
	CookieName string   `json:"cookie_name"`
	CookiePath string   `json:"cookie_path"`
	URLs       []string `json:"urls"`
}

var (
	browserAuthMu          sync.Mutex
	browserAuthFingerprint [sha256.Size]byte
	browserAuthApplied     bool
	browserAuthSyncing     atomic.Bool
)

// browserAuthCookieMaxAge 是 cookie 的存活时长。设一个明确的过期时间而不是留成
// session cookie，是为了让它在 Chrome 重启后仍然留在 profile 里；PAT 本身不过期，
// 这个值只决定"多久之后需要 browserd 再写一次"，而每次拉起 Chrome 都会重写。
const browserAuthCookieMaxAge = 365 * 24 * time.Hour

func resetBrowserAuthSync() {
	browserAuthMu.Lock()
	browserAuthFingerprint = [sha256.Size]byte{}
	browserAuthApplied = false
	browserAuthMu.Unlock()
}

func syncBrowserAuth() error {
	browserAuthMu.Lock()
	defer browserAuthMu.Unlock()

	raw, err := os.ReadFile(browserAuthPath)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	fingerprint := sha256.Sum256(raw)
	if fingerprint != browserAuthFingerprint {
		browserAuthFingerprint = fingerprint
		browserAuthApplied = false
	}
	if browserAuthApplied {
		return nil
	}

	var config browserAuthConfig
	if err := json.Unmarshal(raw, &config); err != nil {
		return fmt.Errorf("解析浏览器认证配置失败: %w", err)
	}
	config.Token = strings.TrimSpace(config.Token)
	config.CookieName = strings.TrimSpace(config.CookieName)
	config.CookiePath = strings.TrimSpace(config.CookiePath)
	if config.CookieName == "" || config.CookiePath == "" {
		return fmt.Errorf("浏览器认证配置缺少 cookie 名或路径")
	}

	expires := time.Now().Add(browserAuthCookieMaxAge)
	if config.Token == "" {
		expires = time.Now().Add(-time.Hour)
	}

	cookies := make([]map[string]any, 0, len(config.URLs))
	for _, rawURL := range config.URLs {
		targetURL, err := normalizeBrowserAuthURL(rawURL)
		if err != nil {
			continue
		}
		cookies = append(cookies, map[string]any{
			"name":     config.CookieName,
			"value":    config.Token,
			"domain":   strings.ToLower(targetURL.Hostname()),
			"path":     config.CookiePath,
			"secure":   targetURL.Scheme == "https",
			"httpOnly": true,
			"sameSite": "Lax",
			"expires":  float64(expires.Unix()),
		})
	}
	if len(cookies) == 0 {
		return fmt.Errorf("浏览器认证配置没有有效 HTTP(S) 地址")
	}

	err = withBrowser(func(conn *cdp) error {
		_, callErr := conn.call("Storage.setCookies", map[string]any{"cookies": cookies})
		return callErr
	})
	if err != nil {
		return fmt.Errorf("写入浏览器登录态失败: %w", err)
	}
	browserAuthApplied = true
	return nil
}

func withBrowser(fn func(*cdp) error) error {
	resp, err := cdpHTTP.Get(CDPBase + "/json/version")
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return err
	}
	var version struct {
		WebSocketDebuggerURL string `json:"webSocketDebuggerUrl"`
	}
	if err := json.Unmarshal(body, &version); err != nil {
		return err
	}
	if version.WebSocketDebuggerURL == "" {
		return fmt.Errorf("没拿到浏览器级 CDP 地址")
	}
	back, _, err := cdpDialer.Dial(version.WebSocketDebuggerURL, nil)
	if err != nil {
		return err
	}
	defer back.Close()
	defer trackCDPConn()()
	return fn(&cdp{ws: back})
}

func syncBrowserAuthBestEffort(background bool) error {
	if _, err := os.Stat(browserAuthPath); err != nil {
		return nil
	}
	if !browserAuthSyncing.CompareAndSwap(false, true) {
		return nil
	}
	run := func() {
		defer browserAuthSyncing.Store(false)
		if err := syncBrowserAuth(); err != nil {
			log.Printf("同步 Blade Agent 浏览器登录态失败: %v", err)
		}
	}
	if background {
		go run()
		return nil
	}
	run()
	return nil
}

func normalizeBrowserAuthURL(raw string) (*url.URL, error) {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return nil, err
	}
	if (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Hostname() == "" {
		return nil, fmt.Errorf("unsupported browser auth URL")
	}
	parsed.User = nil
	parsed.Path = "/"
	parsed.RawPath = ""
	parsed.RawQuery = ""
	parsed.Fragment = ""
	return parsed, nil
}

func launchArgs(exe, profile, startupURL string) []string {
	args := []string{
		"--remote-debugging-port=" + strconv.Itoa(cdpPort()),
		"--remote-debugging-address=127.0.0.1",
		"--remote-allow-origins=*",
		"--user-data-dir=" + profile,
		"--no-first-run", "--no-default-browser-check",
		// 容器适配：无 user namespace 给 Chrome 套自带沙箱；shm 仅 64MB 必须绕开
		"--no-sandbox", "--no-zygote", "--disable-dev-shm-usage",
		"--enable-unsafe-swiftshader", "--disable-site-isolation-trials", "--renderer-process-limit=2",
		"--disable-extensions", "--disable-background-networking", "--disable-sync",
		"--disable-crash-reporter", "--mute-audio",
		"--force-device-scale-factor=" + envOr("BROWSERD_SCALE", "1"),
		"--window-size=" + envOr("BROWSERD_WINDOW", "1280,800"),
		"--lang=" + envOr("BROWSERD_LANG", "zh-CN"),
		"--accept-lang=" + envOr("BROWSERD_ACCEPT_LANG", "zh-CN,zh;q=0.9,en;q=0.8"),
		"--disable-blink-features=AutomationControlled",
		"--user-agent=" + envOr("BROWSERD_UA",
			"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36"),
		"--ignore-certificate-errors",
	}
	base := filepath.Base(exe)
	if base == "headless_shell" || base == "chrome-headless-shell" {
		args = append(args, "--headless")
	} else {
		args = append(args, "--headless=new")
	}
	// Chrome 必须有一个 page 才会持续运行并开放 CDP；这里用无业务含义的占位页，
	// /stream 知道 session 后再认领并导航到主页，避免启动阶段产生无主 Blade 导航页。
	return append(args, startupURL)
}

var startupPageSequence atomic.Uint64

func newStartupPageURL() string {
	return fmt.Sprintf(
		"about:blank#blade-startup-%d-%d",
		time.Now().UnixNano(),
		startupPageSequence.Add(1),
	)
}

var startupPage struct {
	sync.Mutex
	id string
}

func setStartupPage(id string) {
	startupPage.Lock()
	startupPage.id = id
	startupPage.Unlock()
}

func takeStartupPage() string {
	startupPage.Lock()
	defer startupPage.Unlock()
	id := startupPage.id
	startupPage.id = ""
	return id
}

func findStartupPage(ctx context.Context, startupURL string) (string, error) {
	for i := 0; i < 10; i++ {
		pages, _ := listPagesOKContext(ctx)
		for _, page := range pages {
			if page.URL == startupURL {
				return page.ID, nil
			}
		}
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(50 * time.Millisecond):
		}
	}
	return "", nil
}

func wasOOMKilled(status syscall.WaitStatus) bool {
	return status.Signaled() && status.Signal() == syscall.SIGKILL
}

// reapChildren 统一收尸「Chrome 那个进程组」——本进程亲手拉起的 Chrome 主进程，
// 以及（配合 makeSubreaper）它死后被重新挂过来的 renderer/gpu/utility 孤儿。
//
// **只 wait Chrome 的进程组，不用全局 wait4(-1)**：browserd 还会用
// exec.Command(...).CombinedOutput() 跑 ffmpeg（见 record.go），那是完全独立
// 的进程组（未设置 Setpgid，随 browserd 自身的组）。如果这里用 wait4(-1) 抢收
// 所有子进程，会跟 ffmpeg 自己的 Cmd.Wait()/CombinedOutput() 打架——谁先收到
// 谁的退出状态不确定，可能把编码成功的 ffmpeg 收尸成"等不到子进程"的报错，
// 导致录屏收尾失败（Codex review 抓到的真实 P1，实际验证过 ffmpeg 不带
// Setpgid，两者进程组天然不同，用 -pgid 精确限定即可两不相扰）。
//
// **也不能**在别处再对 Chrome 主进程调用 cmd.Wait()：Go 的 os/exec.Cmd.Wait()
// 内部也会 wait4 对应 pid，两处并发 wait 同一个 pid 一样会打架。所以 Chrome
// 主进程「退出后清空指针 + 判断是否疑似被 OOM 杀死」的逻辑统一放在这里，
// launchChrome() 不再自己起 goroutine cmd.Wait()。
func reapChildren() {
	for {
		procMu.Lock()
		pgid := chromePgid
		procMu.Unlock()
		if pgid == 0 {
			time.Sleep(time.Second)
			continue
		}
		var status syscall.WaitStatus
		pid, err := syscall.Wait4(-pgid, &status, 0, nil)
		if err != nil {
			time.Sleep(time.Second)
			continue
		}
		procMu.Lock()
		isOwnedChrome := chrome != nil && chrome.Process != nil && chrome.Process.Pid == pid
		if isOwnedChrome {
			chrome = nil
			pendingChromeStartup = nil
		}
		procMu.Unlock()
		if isOwnedChrome && wasOOMKilled(status) {
			statusMu.Lock()
			oomBackoffUntil = time.Now().Add(8 * time.Second)
			statusMu.Unlock()
			log.Printf("Chrome 疑似被系统 OOM killer 杀死（SIGKILL），退避 8s 后才允许重新拉起")
		}
	}
}

// Cold file reads under IO contention can outlast the old five-second poll.
// Bound one readiness phase, including queued callers, rather than each retry.
const (
	chromeStartupBudget = 15 * time.Second
	chromeProbeBudget   = time.Second
	chromePollInterval  = 100 * time.Millisecond
)

// A stalled CDP endpoint must not consume the whole startup budget per probe.
func chromeReady(ctx context.Context) (bool, error) {
	probe, cancel := context.WithTimeout(ctx, chromeProbeBudget)
	defer cancel()
	req, err := http.NewRequestWithContext(probe, http.MethodGet, CDPBase+"/json/version", nil)
	if err != nil {
		return false, err
	}
	resp, err := cdpHTTP.Do(req)
	if err != nil {
		return false, err
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return false, fmt.Errorf("CDP returned HTTP %d", resp.StatusCode)
	}
	return true, nil
}

func waitChromeReady(ctx context.Context, expected *exec.Cmd) (bool, error) {
	for {
		if err := ctx.Err(); err != nil {
			return false, fmt.Errorf("浏览器未能在期限内就绪: %w", err)
		}
		if expected != nil {
			procMu.Lock()
			exited := chrome != expected
			procMu.Unlock()
			if exited {
				return true, errors.New("Chrome 启动后退出，请检查浏览器运行环境")
			}
		}
		if ready, _ := chromeReady(ctx); ready {
			return false, nil
		}
		select {
		case <-ctx.Done():
			return false, fmt.Errorf("浏览器未能在期限内就绪: %w", ctx.Err())
		case <-time.After(chromePollInterval):
		}
	}
}

func hasPendingChromeStartup() bool {
	procMu.Lock()
	defer procMu.Unlock()
	return pendingChromeStartup != nil
}

// All callers that observe a pending start go through launchMu. Publish both
// fields before clearing pending, so a fast-ready caller cannot miss the page.
func finishChromeStartup(ctx context.Context) error {
	procMu.Lock()
	pending := pendingChromeStartup
	procMu.Unlock()
	if pending == nil {
		return nil
	}
	id, err := findStartupPage(ctx, pending.url)
	if err != nil {
		return err
	} // A later waiter can finish the same start.
	procMu.Lock()
	defer procMu.Unlock()
	if chrome != pending.cmd || pendingChromeStartup != pending {
		return errors.New("Chrome 启动已中断，请稍后重试")
	}
	statusMu.Lock()
	profileUsed = pending.profile
	statusMu.Unlock()
	setStartupPage(id)
	pendingChromeStartup = nil
	return nil
}

func ensureChrome(parent context.Context) error {
	if err := requireManagedBrowser(); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(parent, chromeStartupBudget)
	defer cancel()
	ready := func() error { setLastErr(""); return syncBrowserAuthBestEffort(true) }
	failed := func(err error) error {
		// One departing caller must not overwrite the shared browser status.
		if parent.Err() == nil {
			setLastErr(err.Error())
		}
		return err
	}
	readyLocked := func() error {
		if err := finishChromeStartup(ctx); err != nil {
			return failed(err)
		}
		return ready()
	}
	if ok, _ := chromeReady(ctx); ok && !hasPendingChromeStartup() {
		return ready()
	}
	// Preserve the single launcher, but let queued callers cancel their wait.
	for !launchMu.TryLock() {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(10 * time.Millisecond):
		}
	}
	defer launchMu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	ok, probeErr := chromeReady(ctx)
	if ok {
		return readyLocked()
	}
	procMu.Lock()
	running := chrome
	procMu.Unlock()
	if running != nil || !errors.Is(probeErr, syscall.ECONNREFUSED) {
		// An accepting but slow CDP listener may own live tabs. Wait for it;
		// never launch a competing Chrome because a short probe timed out.
		_, err := waitChromeReady(ctx, running)
		if err != nil {
			return failed(err)
		}
		return readyLocked()
	}
	statusMu.Lock()
	backoffUntil := oomBackoffUntil
	statusMu.Unlock()
	if wait := time.Until(backoffUntil); wait > 0 {
		return failed(fmt.Errorf("Chrome 疑似刚因内存不足被系统杀死，%.0fs 后再试（避免立刻重启又被杀）", wait.Seconds()))
	}
	if time.Since(lastLaunch) < 12*time.Second {
		return failed(errors.New("Chrome 上次启动已退出，请稍后再试"))
	}
	exe := chromeExecutable()
	if exe == "" {
		return failed(errors.New("找不到 Chrome 可执行文件（设 CHROME_BIN 或确认沙盒镜像预装了 Playwright Chromium）"))
	}
	profile := preparedProfileDir()
	exited, err := launchChrome(ctx, exe, profile)
	if err != nil && exited && profile != tempProfileDir && ctx.Err() == nil {
		setProfileWarn("持久 profile 启动失败，已回退临时目录（本次登录态不保留）: " + err.Error())
		_ = prepareProfile(tempProfileDir, 0, time.Now())
		_, err = launchChrome(ctx, exe, tempProfileDir)
	}
	if err != nil {
		return failed(err)
	}
	if err := finishChromeStartup(ctx); err != nil {
		return failed(err)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	setLastErr("")
	return syncBrowserAuthBestEffort(false)
}

func launchChrome(ctx context.Context, exe, profile string) (exited bool, err error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	resetBrowserAuthSync()
	startupURL := newStartupPageURL()
	// Cancellation stops this caller's wait, not the shared Chrome process.
	cmd := exec.Command(exe, launchArgs(exe, profile, startupURL)...)
	cmd.Stdout = nil
	cmd.Stderr = nil
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return true, fmt.Errorf("拉起 Chrome 失败(可执行路径 %s): %w", exe, err)
	}
	_ = os.WriteFile(fmt.Sprintf("/proc/%d/oom_score_adj", cmd.Process.Pid), []byte("1000"), 0)
	lastLaunch = time.Now()
	procMu.Lock()
	chrome = cmd
	chromePgid = cmd.Process.Pid
	pendingChromeStartup = &chromeStartup{cmd: cmd, profile: profile, url: startupURL}
	procMu.Unlock()
	setStartupPage("")
	writeChromePidFile(cmd.Process.Pid)
	return waitChromeReady(ctx, cmd)
}

var chromePidFile = "/tmp/blade-chrome-owned.pid"

func writeChromePidFile(pid int) {
	_ = os.WriteFile(chromePidFile, []byte(strconv.Itoa(pid)), 0o600)
}

func clearChromePidFile() {
	_ = os.Remove(chromePidFile)
}

func findOrphanedChromePid() int {
	b, err := os.ReadFile(chromePidFile)
	if err != nil {
		return 0
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(b)))
	if err != nil || pid <= 0 {
		return 0
	}
	cmdline, err := os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", pid))
	if err != nil {
		return 0
	}
	want := fmt.Sprintf("--remote-debugging-port=%d", cdpPort())
	if !strings.Contains(string(cmdline), want) {
		return 0
	}
	return pid
}

const browserCloseBudget = 4 * time.Second

// Shutdown 关掉当前在管的 Chrome（整进程组），本进程拉起的、或上一个 browserd
// 实例拉起后自己被重启丢了句柄的孤儿都算；返回是否真的杀了点什么。附着的外部
// Chrome（BLADE_CHROME_CDP）永远不动。
//
// 优先用 CDP 官方的 Browser.close 请求 Chrome 自行退出（有机会正常落盘 profile/
// cookie），失败或超时才回退到 SIGKILL 硬杀——两个分支（本进程拉起的/孤儿）都是
// 同一个固定 CDP 端口，orphan 场景一样能收到 Browser.close。
//
// 真的杀掉时把 lastLaunch 清零：不清的话，如果这次关闭发生在上次拉起 12 秒内
// （比如刚拉起来就立刻判断不需要了），ensureChrome() 的冷却防抖会以为"上次
// 拉起还没起来、正在等"，白等最多 3 秒再报"启动中"，而不是真的重新拉起——
// 跟 ShutdownHandler 自己承诺的"下次任何操作会自动重新拉起"矛盾。锁顺序跟
// ensureChrome() 保持一致（先 launchMu 后 procMu）；CDP 往返期间不占 procMu，
// 只占 launchMu（跟 syncBrowserAuthBestEffort 在 ensureChrome() 里的做法一致），
// 避免挡住 reapChildren() 收尸。
//
// owned 分支一旦决定要杀，立刻在这里把 chrome 清空，不等真正杀掉之后再清：
// SIGKILL 兜底发出后，reapChildren() 的 Wait4 几乎立刻就能收到这个进程的退出
// 状态，如果这时候 chrome 还没置空，它会把 chrome.Process.Pid == pid 判定成
// "这是我们在管的 Chrome 意外退出"，进而把这次主动关闭的 SIGKILL 误判成 OOM
// killer 干的（wasOOMKilled 只看 Signaled()+SIGKILL，分不清是谁发的），触发
// 8 秒的 OOM 退避——紧跟着的下一条浏览器命令会被 ensureChrome() 拒绝，报一句
// 名不副实的"疑似刚因内存不足被杀死"，其实只是正常关闭。提前清空后，
// reapChildren 收尸时看到的已经是 chrome==nil，不会再触发这条误判。
func Shutdown() bool {
	launchMu.Lock()
	defer launchMu.Unlock()

	procMu.Lock()
	owned := chrome != nil && chrome.Process != nil
	pid := 0
	if owned {
		pid = chrome.Process.Pid
		chrome = nil
		pendingChromeStartup = nil
	}
	procMu.Unlock()
	if !owned {
		pid = findOrphanedChromePid()
	}
	if pid == 0 {
		return false
	}

	resetBrowserAuthSync()
	setStartupPage("")
	if !closeBrowserGracefully(pid) {
		killChromeGroup(pid)
	}

	clearChromePidFile()
	lastLaunch = time.Time{}
	return true
}

// closeBrowserGracefully 通过 CDP 官方的 Browser.close 请求 Chrome 自行退出。
// 等待期间只用 kill -0（Signal(0)）探活，不调用 wait()/Wait4()——Chrome 主进程的
// 收尸统一由 reapChildren() 负责（见该函数注释），这里重复 wait 会跟它打架。
// Browser.close 得到响应前 Chrome 往往已经断开 WS 连接，call() 的错误因此不作数，
// 只看进程是否真的退出；预算耗尽仍存活则返回 false，调用方回退 SIGKILL 保底。
//
// CDP 往返放进 goroutine、用 select 卡一个总预算，而不是直接同步调用 withBrowser：
// CDP 卡死时 withBrowser 自己可能要等到 cdpHTTP/cdpDialer/call() 各自的超时叠加
// 起来才返回（最长 15s+），远超 browserCloseBudget，必须能在预算到点时不再等
// 它、直接转向硬杀（该 goroutine 会在自己的超时后独立收尾，不影响这里提前返回）。
func closeBrowserGracefully(pid int) bool {
	deadline := time.Now().Add(browserCloseBudget)

	closeDone := make(chan struct{})
	go func() {
		_ = withBrowser(func(conn *cdp) error {
			_, err := conn.call("Browser.close", nil)
			return err
		})
		close(closeDone)
	}()
	select {
	case <-closeDone:
	case <-time.After(time.Until(deadline)):
		return false
	}

	for {
		if !processAlive(pid) {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func processAlive(pid int) bool {
	process, err := os.FindProcess(pid)
	if err != nil {
		return false
	}
	return process.Signal(syscall.Signal(0)) == nil
}

func killChromeGroup(pid int) {
	_ = syscall.Kill(-pid, syscall.SIGKILL)
}

// ShutdownHandler 主动释放 Chrome 进程（智能体判断当前不再需要浏览器时调用，
// 不用等 idleReaper 的默认 10 分钟空闲超时）。下次任何请求经 ensureChrome
// 秒级拉回一个全新的 Chrome——不保留关闭前的标签，跟 idleReaper 自动回收后
// 再拉起是同一种"空白重开"语义，不做持久化恢复（曾经做过按会话落盘/冷启动
// 恢复标签的机制，因为智能体误判调用 shutdown 时可能连带丢掉用户还在用的、
// 但当下没在镜像面板里看的标签数据，权衡后已经去掉，见 git 历史）。
//
// 镜像面板有观看端时硬性拒绝，不接受 confirm 绕过：viewers 是后端能直接核实
// 的信号（不像"用户是不是已经在聊天里同意关闭"那种只有智能体自己知道、后端
// 没法验证的东西），"正在看的人不会被没商量地打断"应该是一个不留例外的边界，
// 不是一个"智能体自认为问过用户就能绕开"的软限制。这也顺带解决了另一个问题：
// 镜像面板开着时，它自己的 /stream 连接（断线会自动重连，重连时 browserd 会
// ensureChrome）和轮询 /tabs 都会在数秒内让 Chrome 复活，允许 confirm 强关只
// 会关出一个"表面成功、实际立刻被复活"的假象；卡在这道硬边界之前，就不存在
// 「先假装成功、再被复活」这种半吊子状态了——要么真关成功（此时必然没有观看
// 端在拉着它），要么老老实实报错。
//
// 存在归属别的会话的标签页时默认拒绝（session 为空则任何已归属标签都算别人
// 的），可以带 ?confirm=1 强制执行——这是跨会话协调问题，不是"正在看的人被
// 实时打断"，允许智能体在确认过之后强制推进。
//
// 录制中始终拒绝，不受 confirm 影响：直接杀会让 ffmpeg 收不到收尾信号，
// 录屏文件要么损坏要么丢失，必须先 chrome record stop。
//
// 接管中同样始终拒绝，不受 confirm 影响：跟"镜像面板有观看端"是同一类不留
// 例外的边界，而且判断更可靠——viewers 只在 WS 连上时才 >0，接管开始后 WS
// 还没连上、或者正在断线重连的这几秒窗口里 viewers 恰好是 0，会漏过 viewers
// 检查（Codex review 抓到的真实 bug：chrome shutdown 走 main() 里的直接分发，
// 不经过 daemon/execute_verb，压根碰不到那道会话级接管检查，本来就是另开的
// 一个入口，跟 record start 已经在这里单独补的检查是同一个道理）。
//
// 查 manualControl.anyActive()（任意会话），不是 manualControl.active(session)
// （只查发起这次请求的会话）：Chrome 进程是所有会话共用的唯一资源，持久沙盒
// 下同一用户的另一个并发会话正在接管时，这次请求带的 session 自己没在接管，
// 按会话粒度查会直接放过，把用户正盯着的浏览器进程从另一个会话里关掉（Codex
// review 二轮又抓到的真实 bug，跟 otherSessionOwnsTabs 检查"是不是别的会话
// 拥有标签页"是同一个道理——shutdown 影响全部会话，判断范围也必须是全部会话）。
func ShutdownHandler(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	session := r.URL.Query().Get("session")
	if manualControl.anyActive() {
		writeErr(w, http.StatusConflict, "用户正在接管浏览器，不能关闭（不接受 confirm 强制）。等接管结束后再试")
		return
	}
	if hasActiveRecording() {
		writeErr(w, http.StatusConflict, "有录制正在进行，请先 chrome record stop 再关闭浏览器")
		return
	}
	if n := viewers.Load(); n > 0 {
		writeErr(w, http.StatusConflict,
			fmt.Sprintf("镜像面板当前有 %d 个观看端，正在看的人不能被没商量地关掉，"+
				"拒绝关闭（不接受 confirm 强制）。等对方关闭面板后再试", n))
		return
	}
	shutdownGuardMu.Lock()
	defer shutdownGuardMu.Unlock()
	if r.URL.Query().Get("confirm") != "1" {
		if otherSessionOwnsTabs(session) {
			writeErr(w, http.StatusConflict,
				"有别的会话正在使用这个共享 Chrome（有它的标签页打开），拒绝关闭。"+
					"确认要关（比如已经跟用户确认过）请带 confirm=1 重试")
			return
		}
	}
	if manualControl.anyActive() {
		writeErr(w, http.StatusConflict, "用户正在接管浏览器，不能关闭（不接受 confirm 强制）。等接管结束后再试")
		return
	}
	if hasActiveRecording() {
		writeErr(w, http.StatusConflict, "有录制正在进行，请先 chrome record stop 再关闭浏览器")
		return
	}
	if n := viewers.Load(); n > 0 {
		writeErr(w, http.StatusConflict,
			fmt.Sprintf("镜像面板当前有 %d 个观看端，正在看的人不能被没商量地关掉，"+
				"拒绝关闭（不接受 confirm 强制）。等对方关闭面板后再试", n))
		return
	}
	wasRunning := Shutdown()
	writeData(w, map[string]any{"ok": true, "wasRunning": wasRunning})
}

func ownedChromeRunning() bool {
	procMu.Lock()
	defer procMu.Unlock()
	return chrome != nil && chrome.Process != nil
}

func chromeMightBeRunning() bool {
	return ownedChromeRunning() || findOrphanedChromePid() > 0
}

func cdpClientCount() int {
	b, err := os.ReadFile("/proc/net/tcp")
	if err != nil {
		return 0
	}
	want := fmt.Sprintf(":%04X", cdpPort())
	n := 0
	for _, line := range strings.Split(string(b), "\n")[1:] {
		f := strings.Fields(line)
		if len(f) > 3 && f[3] == "01" && strings.HasSuffix(f[1], want) {
			n++
		}
	}
	return n
}

func alive() bool {
	resp, err := cdpHTTP.Get(CDPBase + "/json/version")
	if err != nil {
		return false
	}
	resp.Body.Close()
	return resp.StatusCode == http.StatusOK
}

// browserUA 取 Chrome 原生 User-Agent，手机模式切回桌面时复位 UA 用
// （CDP 没有 clearUserAgentOverride，只能再 set 回默认值）。
func browserUA() string {
	resp, err := cdpHTTP.Get(CDPBase + "/json/version")
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	var v struct {
		UserAgent string `json:"User-Agent"`
	}
	_ = json.Unmarshal(b, &v)
	return v.UserAgent
}

func listPages() []target {
	pages, _ := listPagesOK()
	return pages
}

func listPagesOK() (pages []target, ok bool) {
	return listPagesOKContext(context.Background())
}

func listPagesOKContext(ctx context.Context) (pages []target, ok bool) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, CDPBase+"/json", nil)
	if err != nil {
		return nil, false
	}
	resp, err := cdpHTTP.Do(req)
	if err != nil {
		return nil, false
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, false
	}
	var ts []target
	if json.Unmarshal(b, &ts) != nil {
		return nil, false
	}
	out := ts[:0]
	for _, t := range ts {
		if t.Type == "page" {
			out = append(out, t)
		}
	}
	return out, true
}

const shutdownGuardQueryBudget = 4 * time.Second

func listPagesOKBounded(budget time.Duration) (pages []target, ok bool) {
	type result struct {
		pages []target
		ok    bool
	}
	done := make(chan result, 1)
	go func() {
		p, k := listPagesOK()
		done <- result{p, k}
	}()
	select {
	case r := <-done:
		return r.pages, r.ok
	case <-time.After(budget):
		return nil, false
	}
}

func targetExists(id string) bool {
	if id == "" {
		return false
	}
	for _, t := range listPages() {
		if t.ID == id && t.WebSocketDebuggerURL != "" {
			return true
		}
	}
	return false
}

func targetWS(id string) (string, error) {
	pages := listPages()
	for _, t := range pages {
		if t.WebSocketDebuggerURL == "" {
			continue
		}
		if id == "" || t.ID == id {
			return t.WebSocketDebuggerURL, nil
		}
	}
	if id != "" {
		return "", fmt.Errorf("标签页不存在: %s", id)
	}
	_, _ = newTab("about:blank")
	for _, t := range listPages() {
		if t.WebSocketDebuggerURL != "" {
			return t.WebSocketDebuggerURL, nil
		}
	}
	return "", fmt.Errorf("找不到可用的 page 目标")
}

// newTabURL 拼出 PUT /json/new 的完整请求地址。目标 URL 直接拼进 query
// （Chrome CDP /json/new 的约定，不是 ?url=<...> 这种键值对形式）。必须转义：
// 不转义时 URL 里的 # 会被当成本次 HTTP 请求自身的 fragment（fragment 只在
// 客户端有意义，永不出现在实际发给 Chrome 的请求行里），hash 路由类 SPA
// （如 http://localhost:5173/#/settings）打开新标签会丢了 # 后面的路由，
// 落在应用首页而不是目标页面。单独拆函数，方便不起真实 Chrome 也能单测。
func newTabURL(rawURL string) string {
	u := CDPBase + "/json/new"
	if rawURL != "" {
		u += "?" + url.QueryEscape(rawURL)
	}
	return u
}

// newTab 新建标签页（Chrome ≥111 要求 PUT /json/new），返回新 target 的 id
// 供归属登记。标签上限由调用方先经 enforceTabCaps 腾位（按会话计）。
func newTab(rawURL string) (string, error) {
	id, err := newTabQuiet(rawURL)
	if err != nil {
		return "", err
	}
	markFront(id)
	return id, nil
}

func newTabQuiet(rawURL string) (string, error) {
	u := newTabURL(rawURL)
	req, err := http.NewRequest(http.MethodPut, u, nil)
	if err != nil {
		return "", fmt.Errorf("构造新建标签页请求失败: %w", err)
	}
	resp, err := cdpHTTP.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		return "", fmt.Errorf("新建标签页失败: %s", resp.Status)
	}
	b, _ := io.ReadAll(resp.Body)
	var t target
	_ = json.Unmarshal(b, &t)
	if t.ID == "" {
		return "", fmt.Errorf("新建标签页没有返回 target id")
	}
	return t.ID, nil
}

func closeTab(id string) error {
	resp, err := cdpHTTP.Get(CDPBase + "/json/close/" + id)
	if err != nil {
		return err
	}
	resp.Body.Close()
	return nil
}

// 最近被"前置"的标签追踪（agent chrome-cli 激活/导航/新建，或用户在面板里手动切）。
// watcher 据此广播「活跃标签」，而不是靠 Chrome /json 的顺序——headless Chrome 里
// /json/activate 激活一个老标签**不一定**把它重排到 /json 队首，导致 watcher 看
// pages[0] 没变而不广播，面板便不跟随（实测：读 `--tab 0` 这类老标签时偶发不跳）。
// 显式记录「谁被前置」把跟随和 /json 顺序解耦，可靠。gen 单调递增供 watcher 判变。
var (
	frontMu  sync.Mutex
	frontID  string
	frontGen uint64
)

func markFront(id string) {
	if id == "" {
		return
	}
	frontMu.Lock()
	changed := id != frontID
	if changed {
		frontID = id
		frontGen++
	}
	frontMu.Unlock()
	if changed {
		notifyFrontChanged()
	}
}

func frontSnapshot() (string, uint64) {
	frontMu.Lock()
	defer frontMu.Unlock()
	return frontID, frontGen
}

func activateTab(id string) error {
	resp, err := cdpHTTP.Get(CDPBase + "/json/activate/" + id)
	if err != nil {
		return err
	}
	resp.Body.Close()
	tabOwners.touch(id)
	markFront(id)
	return nil
}

func (c *cdp) call(method string, params map[string]any) (json.RawMessage, error) {
	c.mu.Lock()
	c.id++
	id := c.id
	err := c.ws.WriteJSON(map[string]any{"id": id, "method": method, "params": params})
	c.mu.Unlock()
	if err != nil {
		return nil, err
	}
	_ = c.ws.SetReadDeadline(time.Now().Add(5 * time.Second))
	for {
		_, data, err := c.ws.ReadMessage()
		if err != nil {
			return nil, err
		}
		var r struct {
			ID     int             `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  *struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		if json.Unmarshal(data, &r) != nil || r.ID != id {
			continue
		}
		if r.Error != nil {
			return nil, fmt.Errorf("%s", r.Error.Message)
		}
		return r.Result, nil
	}
}

func withTab(id string, fn func(*cdp) error) error {
	ws, err := targetWS(id)
	if err != nil {
		return err
	}
	back, _, err := cdpDialer.Dial(ws, nil)
	if err != nil {
		return err
	}
	defer back.Close()
	defer trackCDPConn()()
	return fn(&cdp{ws: back})
}

func tabReload(id string) error {
	return withTab(id, func(c *cdp) error { _, err := c.call("Page.reload", nil); return err })
}

func tabNavigate(id, url string) error {
	return withTab(id, func(c *cdp) error {
		_, err := c.call("Page.navigate", map[string]any{"url": url})
		return err
	})
}

func tabHistory(id string, delta int) error {
	return withTab(id, func(c *cdp) error {
		res, err := c.call("Page.getNavigationHistory", nil)
		if err != nil {
			return err
		}
		var h struct {
			CurrentIndex int `json:"currentIndex"`
			Entries      []struct {
				ID int `json:"id"`
			} `json:"entries"`
		}
		if err := json.Unmarshal(res, &h); err != nil {
			return err
		}
		i := h.CurrentIndex + delta
		if i < 0 || i >= len(h.Entries) {
			return nil
		}
		_, err = c.call("Page.navigateToHistoryEntry", map[string]any{"entryId": h.Entries[i].ID})
		return err
	})
}
