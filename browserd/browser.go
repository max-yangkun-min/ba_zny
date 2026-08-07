// browser.go：headless Chrome 的生命周期与 CDP 基础操作。
// 移植自 Roam(ttmux) backend/browser/browser.go，沙盒化改动：
//   - 永远无头（沙盒无显示器），删平台判断（WSL/macOS）；
//   - CDP 端口固定（沙盒内独占，无需自动换端口/持久化记录）；
//   - 启动参数用 M0 实测定稿的裁剪集（进程 13→5-6，cgroup 内存 ~124MB@4tab）；
//   - 拉起后设 oom_score_adj=1000：配额顶满时内核先杀 Chrome（可无感重启），
//     而不是用户的 dev server。
package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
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

// cdpHTTP 给所有打向 Chrome 的 HTTP 调用兜一个超时。http.Get / http.DefaultClient
// 没有超时，而 Chrome 会进入"TCP 还 accept、HTTP 不回包"的半死状态（内存压力下实际
// 发生过，/health 的 lastErr 就是为这类情况准备的）。认证同步是在 browserAuthMu 里
// 发这些请求的，一旦永久挂住，锁跟着永不释放，launchChrome 和 Shutdown 里的
// resetBrowserAuthSync 会连同 launchMu / procMu 一起被拖死。
var cdpHTTP = &http.Client{Timeout: 10 * time.Second}

// cdpDialer 同理，给 CDP WebSocket 握手一个比 gorilla 默认值（45s）更贴合本地回环的上限。
var cdpDialer = &websocket.Dialer{HandshakeTimeout: 10 * time.Second}

// 仅登记「本进程亲手拉起」的 Chrome，用于回收；附着到已存在的 Chrome 时为 nil，不回收。
var (
	procMu sync.Mutex
	chrome *exec.Cmd

	// chromePgid 是「本进程亲手拉起的」那个 Chrome 进程组的 gid（Setpgid:true 下
	// gid == 主进程 pid）。reapChildren() 只对这一个进程组调用 wait4(-pgid)，
	// 不是全局 wait4(-1)——browserd 还会用 exec.Command(...).CombinedOutput()
	// 跑 ffmpeg（见 record.go），那是完全独立的进程组；如果收尸用 wait4(-1) 抢
	// 收所有子进程，会跟 ffmpeg 自己的 Cmd.Wait() 打架，偶发把编码成功的 ffmpeg
	// 收尸成"等不到子进程"的报错（Codex review 抓到的真实 P1）。
	chromePgid int

	launchMu   sync.Mutex // 串行化拉起，避免并发同时各拉一个
	lastLaunch time.Time  // 冷却防抖：端口没起来时别每次请求都重开

	// oomBackoffUntil：疑似被系统 OOM killer 杀死后的退避截止时刻。压测实锤：
	// 内存紧张时立刻重启 Chrome 大概率几秒内又被杀（46 次杀进程/4 分钟，8 并发
	// 场景），纯粹空转浪费 CPU 并制造更多 chrome-cli 请求撞见"Chrome 刚死"的
	// 窗口。命中 SIGKILL 就多等一会儿，给内存喘口气，而不是无脑立刻再拉起。
	oomBackoffUntil time.Time

	statusMu    sync.Mutex
	lastErr     string // 最近一次 ensureChrome 失败原因，供 /health 回显
	profileWarn string // 持久 profile 回退警告：粘性，不随启动成功清除（成功≠持久化在生效）
	profileUsed string // 当前 Chrome 实际使用的 user-data-dir，供 /health 回显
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

// chromeExecutable 探测 Chrome 可执行文件：env 显式指定 > 沙盒预装 Playwright 的
// headless_shell（最瘦）> 完整版 chromium > PATH。
func chromeExecutable() string {
	if v := os.Getenv("CHROME_BIN"); v != "" {
		if _, err := os.Stat(v); err == nil {
			return v
		}
	}
	playwrightRoot := envOr("PLAYWRIGHT_BROWSERS_PATH", "/opt/blade/playwright")
	for _, pattern := range []string{
		filepath.Join(playwrightRoot, "chromium_headless_shell-*", "chrome-linux", "headless_shell"),
		filepath.Join(playwrightRoot, "chromium_headless_shell-*", "chrome-headless-shell-linux64", "chrome-headless-shell"),
		filepath.Join(playwrightRoot, "chromium-*", "chrome-linux", "chrome"),
		filepath.Join(playwrightRoot, "chromium-*", "chrome-linux64", "chrome"),
	} {
		if m, _ := filepath.Glob(pattern); len(m) > 0 {
			return m[len(m)-1] // 多版本取最新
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
	// browserAuthApplied：当前 fingerprint 的 cookie 是否已经写进去了。cookie 装的是
	// 不会过期的 PAT，写一次就一直有效，所以不需要按 origin 记状态、也不需要定期重写。
	browserAuthApplied bool
	// browserAuthSyncing：后台同步是否正在进行，见 syncBrowserAuthBestEffort。
	browserAuthSyncing atomic.Bool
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

// syncBrowserAuth 把 provider 写入的当前用户认证状态写成 cookie。
//
// 为什么是 cookie 而不是 localStorage：沙盒 Chrome 要用这份登录态的场合是**导航**
// （SDK 弹出的授权页），而导航带不了 Authorization 头，localStorage 也不参与导航。
// 历史实现为此绕出过一条 fetch + document.write 的假导航链路，那条链路把服务端下发
// 的 CSP 一起丢掉了，最终表现是授权页的收尾脚本被 CSP 挡住、窗口关不掉也发不出消息。
// 换成 cookie 之后导航天然带鉴权，那一整套（引导标签、等文档落地、按 origin 退避、
// 已同步 origin 记录）都不再需要。
//
// cookie 限定在 Server 的授权页路径下（见 CookiePath）。cookie 按域名共享、不区分
// 端口，不限路径的话，沙盒里智能体开发的应用页（另一个端口）也能带着它调 Server 的
// 任意接口，授权这道关就形同虚设了。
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

	// Token 为空表示清除登录态：写一条已经过期的同名 cookie，浏览器收到就把它删掉。
	// 不用 Storage.clearCookies——那会连沙盒里其它站点的 cookie 一起清掉。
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

// withBrowser 连到 Chrome 的浏览器级 CDP 端点，执行 fn 后断开。cookie 是浏览器级
// 状态，不依赖任何标签页，所以这里不需要（也不该）去开一个标签。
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
	return fn(&cdp{ws: back})
}

// syncBrowserAuthBestEffort 同步一次登录态，错误只记日志。
//
// background 决定放不放后台：写入路径可能要开一个引导标签并等它加载（见
// updateBrowserAuthStorage），常规调用方是各 HTTP handler 里的 ensureChrome，不该为
// 此多等几百毫秒。但 Chrome 刚拉起来那一次必须同步做完——那正是"用户第一次点开应用"
// 的路径：POST /tabs 先 ensureChrome、紧接着就把应用页开出去，而应用弹出的授权页一
// 加载就读 localStorage。放后台就成了引导标签和授权页赛跑，赢不赢全看运气。
// 同一时刻只跑一次：并发进来的都读同一份配置，排队重做没有意义。
func syncBrowserAuthBestEffort(background bool) error {
	// 没有配置文件时（绝大多数场景，也包括所有单测）连 goroutine 都不派：省掉无谓的
	// 后台任务，也避免它活过调用方的生命周期。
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

// launchArgs 组装启动参数：M0 实测定稿的裁剪集（见仓库 docs 浏览器接入方案 §2.1）。
// profile 由调用方经 preparedProfileDir 整备（TTL 判定 + 清 Singleton 锁，见 profile.go）。
func launchArgs(exe, profile string) []string {
	args := []string{
		"--remote-debugging-port=" + strconv.Itoa(cdpPort()),
		"--remote-debugging-address=127.0.0.1",
		"--remote-allow-origins=*",
		"--user-data-dir=" + profile,
		"--no-first-run", "--no-default-browser-check",
		// 容器适配：无 user namespace 给 Chrome 套自带沙箱；shm 仅 64MB 必须绕开
		"--no-sandbox", "--no-zygote", "--disable-dev-shm-usage",
		// 进程裁剪：站点隔离在沙盒单用户场景无收益
		// 不能加 --disable-gpu：会连带禁掉 WebGL2（Cesium/deck.gl 等地图库的高亮/特效层依赖），
		// 只留 WebGL1 靠一条已弃用的自动降级路径能跑；--enable-unsafe-swiftshader 显式选择软件
		// 渲染（沙盒容器本就没有直通的硬件 GPU），WebGL1/2 都走纯软件光栅化，不会去找硬件 GPU。
		"--enable-unsafe-swiftshader", "--disable-site-isolation-trials", "--renderer-process-limit=2",
		"--disable-extensions", "--disable-background-networking", "--disable-sync",
		"--disable-crash-reporter", "--mute-audio",
		// 渲染密度默认 1（dpr=2 像素缓冲 ×4）；前端「高清」档经 emulate 消息按需覆盖
		"--force-device-scale-factor=" + envOr("BROWSERD_SCALE", "1"),
		"--window-size=" + envOr("BROWSERD_WINDOW", "1280,800"),
		// 语言/地区：容器 locale 是 C.UTF-8，Chrome 默认 UI=en-US 且请求不带
		// Accept-Language，搜索引擎按此返回英文结果（中文搜索却出一堆英文）。显式设
		// 中文 UI + Accept-Language，让 Bing/Baidu 等返回中文结果。可用 env 覆盖适配他区。
		"--lang=" + envOr("BROWSERD_LANG", "zh-CN"),
		"--accept-lang=" + envOr("BROWSERD_ACCEPT_LANG", "zh-CN,zh;q=0.9,en;q=0.8"),
		// 反自动化指纹（降低百度/必应等站点的人机验证触发率；真弹验证码由用户面板接管兜底）：
		// AutomationControlled 关掉 navigator.webdriver=true；UA 去掉 "HeadlessChrome" 字样
		"--disable-blink-features=AutomationControlled",
		"--user-agent=" + envOr("BROWSERD_UA",
			"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36"),
	}
	// headless_shell 二进制本身即无头（--headless 兼容无害）；完整版 Chrome 需要 --headless=new
	if strings.Contains(exe, "headless-shell") {
		args = append(args, "--headless")
	} else {
		args = append(args, "--headless=new")
	}
	// 初始页开导航主页（browserd 自带），替代空白页
	return append(args, homeURL())
}

// wasOOMKilled 启发式判断进程是否疑似被系统 OOM killer 杀死（收到 SIGKILL）。
// 不追求 100% 准确（SIGKILL 也可能来自我们自己的 Shutdown() 或用户手动 kill），
// 命中时只是一个信号：当时内存很紧，立刻重启大概率又是送死。
func wasOOMKilled(status syscall.WaitStatus) bool {
	return status.Signaled() && status.Signal() == syscall.SIGKILL
}

// makeSubreaper 把本进程注册为 child subreaper（prctl(PR_SET_CHILD_SUBREAPER)）。
// 容器 PID 1 是 sleep infinity，不会 reap 任何进程；Chrome 主进程异常退出
// （OOM/崩溃）时，它还没退出干净的 renderer/gpu/utility 子进程会被重新挂到
// PID 1 下——PID 1 永远不 wait()，这些子进程就变成永久占着 pid 槽位的僵尸
// （压测实锤：高并发 + 持续内存压力场景下，几分钟内能攒下几十个）。注册为
// subreaper 后，这些孤儿会被重新挂到本进程下，交给 reapChildren() 统一收尸。
func makeSubreaper() {
	const prSetChildSubreaper = 36 // linux/prctl.h：PR_SET_CHILD_SUBREAPER
	if _, _, errno := syscall.Syscall(syscall.SYS_PRCTL, prSetChildSubreaper, 1, 0); errno != 0 {
		log.Printf("注册 child subreaper 失败（非 Linux 或权限不足，孤儿子进程可能无法被回收）: %v", errno)
	}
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
			// 还没拉起过 Chrome，没有进程组可等；避免忙等，等下一轮 launchChrome
			// 设好 chromePgid 再开始收尸。
			time.Sleep(time.Second)
			continue
		}
		var status syscall.WaitStatus
		pid, err := syscall.Wait4(-pgid, &status, 0, nil)
		if err != nil {
			// ECHILD：这个进程组暂时没有可等的子进程（比如都还活着，或者 Chrome
			// 已重启换了新 pgid）；其它错误（如 EINTR）同样退避一下再重试。
			time.Sleep(time.Second)
			continue
		}
		procMu.Lock()
		isOwnedChrome := chrome != nil && chrome.Process != nil && chrome.Process.Pid == pid
		if isOwnedChrome {
			chrome = nil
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

// ensureChrome 确保调试端口可用；不可用则拉起。串行 + 冷却 + 不重复拉起
// （详细动机见 ttmux 原注释：并发/轮询期间重复拉起会导致多实例互踢）。
func ensureChrome() error {
	if alive() {
		return syncBrowserAuthBestEffort(true)
	}
	launchMu.Lock()
	defer launchMu.Unlock()
	if alive() { // 双检：等锁期间可能已被别的请求拉起
		return syncBrowserAuthBestEffort(true)
	}
	procMu.Lock()
	running := chrome != nil && chrome.Process != nil
	procMu.Unlock()
	if running || time.Since(lastLaunch) < 12*time.Second {
		for i := 0; i < 30; i++ {
			if alive() {
				return syncBrowserAuthBestEffort(true)
			}
			time.Sleep(100 * time.Millisecond)
		}
		err := fmt.Errorf("Chrome 启动中或上次未就绪，调试端口 %s 暂未就绪", CDPBase)
		setLastErr(err.Error())
		return err
	}

	statusMu.Lock()
	backoffUntil := oomBackoffUntil
	statusMu.Unlock()
	if wait := time.Until(backoffUntil); wait > 0 {
		// 刚检测到疑似 OOM 杀死，内存大概率还没缓过来：立刻重启大概率又送死，
		// 白白多制造一次 OOM 事件和进程 churn（压测实锤 8 并发下这样的抖动很
		// 频繁）。明确报错让调用方知道要等一等，而不是无声地陷入重启-被杀循环。
		err := fmt.Errorf("Chrome 疑似刚因内存不足被系统杀死，%.0fs 后再试（避免立刻重启又被杀）", wait.Seconds())
		setLastErr(err.Error())
		return err
	}

	exe := chromeExecutable()
	if exe == "" {
		err := fmt.Errorf("找不到 Chrome 可执行文件（设 CHROME_BIN 或确认沙盒镜像预装了 Playwright Chromium）")
		setLastErr(err.Error())
		return err
	}
	profile := preparedProfileDir()
	exited, err := launchChrome(exe, profile)
	if err != nil && exited && profile != tempProfileDir {
		// 持久 profile 可能损坏或被残留实例占用：回退临时目录再试一次，
		// 保可用性优先——宁可本次登录态不保留，不能让浏览器起不来。
		setProfileWarn("持久 profile 启动失败，已回退临时目录（本次登录态不保留）: " + err.Error())
		_ = prepareProfile(tempProfileDir, 0, time.Now())
		_, err = launchChrome(exe, tempProfileDir)
	}
	if err != nil {
		setLastErr(err.Error())
		return err
	}
	setLastErr("")
	// 刚拉起的 Chrome：同步注入完再返回，理由见 syncBrowserAuthBestEffort。
	return syncBrowserAuthBestEffort(false)
}

// launchChrome 拉起一个 Chrome 并等调试端口就绪。exited 报告失败时进程是否已退出
// （随即退出多半是 profile/seccomp/参数问题，调用方据此决定是否换 profile 重试）。
func launchChrome(exe, profile string) (exited bool, err error) {
	resetBrowserAuthSync()
	cmd := exec.Command(exe, launchArgs(exe, profile)...)
	cmd.Stdout = nil
	cmd.Stderr = nil
	// 自成进程组：回收时可整组 kill（含 renderer/network service 等子进程）
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return true, fmt.Errorf("拉起 Chrome 失败(可执行路径 %s): %w", exe, err)
	}
	// OOM 牺牲顺序：内存顶满时先杀 Chrome（子进程继承此值）。写失败不致命。
	_ = os.WriteFile(fmt.Sprintf("/proc/%d/oom_score_adj", cmd.Process.Pid), []byte("1000"), 0)
	lastLaunch = time.Now()
	procMu.Lock()
	chrome = cmd
	chromePgid = cmd.Process.Pid // Setpgid:true 下，进程组 gid == 组长（本进程）的 pid
	procMu.Unlock()
	// 收尸交给 reapChildren() 统一处理（见该函数注释：只收 Chrome 这一个进程组，
	// 不影响 ffmpeg 等其它子进程自己的 Cmd.Wait()）。这里只管等端口就绪，
	// 「chrome == nil」由 reapChildren() 在检测到本进程退出时清空。
	for i := 0; i < 50; i++ { // 最多等 5s
		if alive() {
			statusMu.Lock()
			profileUsed = profile
			statusMu.Unlock()
			return false, nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	procMu.Lock()
	exited = chrome == nil
	procMu.Unlock()
	if exited {
		return true, fmt.Errorf("Chrome 启动后随即退出（常见：seccomp 未放行 clone3，profile 被锁/损坏，或参数/路径有误）")
	}
	return false, fmt.Errorf("Chrome 调试端口 %s 未就绪", CDPBase)
}

// Shutdown 回收本进程拉起的 Chrome（整进程组）。附着的外部 Chrome 不动。
func Shutdown() {
	procMu.Lock()
	defer procMu.Unlock()
	if chrome == nil || chrome.Process == nil {
		return
	}
	resetBrowserAuthSync()
	if pgid, err := syscall.Getpgid(chrome.Process.Pid); err == nil {
		_ = syscall.Kill(-pgid, syscall.SIGKILL)
	} else {
		_ = chrome.Process.Kill()
	}
	chrome = nil
}

// ownedChromeRunning 报告是否有「本进程拉起且仍在运行」的 Chrome（空闲回收只回收自己拉的）。
func ownedChromeRunning() bool {
	procMu.Lock()
	defer procMu.Unlock()
	return chrome != nil && chrome.Process != nil
}

// cdpClientCount 数 CDP 端口上的既存 TCP 连接（内核表 /proc/net/tcp 中
// local_port=9222 且 ESTABLISHED 的服务端 socket 数）——用于探测 LLM 的
// playwright / chrome-cli 是否仍附着，防止空闲回收误杀正在被操作的 Chrome。
func cdpClientCount() int {
	b, err := os.ReadFile("/proc/net/tcp")
	if err != nil {
		return 0
	}
	want := fmt.Sprintf(":%04X", cdpPort())
	n := 0
	for _, line := range strings.Split(string(b), "\n")[1:] {
		f := strings.Fields(line)
		// f[1]=local_address f[3]=st（01=ESTABLISHED）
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

// listPages 返回所有 page 类型的标签页（过滤 service worker / iframe 等其它 target）。
func listPages() []target {
	resp, err := cdpHTTP.Get(CDPBase + "/json")
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	var ts []target
	if json.Unmarshal(b, &ts) != nil {
		return nil
	}
	pages := ts[:0]
	for _, t := range ts {
		if t.Type == "page" {
			pages = append(pages, t)
		}
	}
	return pages
}

// targetExists 报告给定 target id 当前是否仍是一个可连的 page（用于优雅处理
// 「正在观看的标签被关掉」——已消失就别再拿旧 id 硬连，回退到会话其它标签）。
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

// targetWS 返回指定标签页的 CDP WebSocket 地址。id 为空 → 第一个 page；一个都没有则新建空白页。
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
	markFront(id) // 新标签即前置，watcher 据此广播让面板跟到新标签
	return id, nil
}

// newTabQuiet 只新建标签，不动前台焦点。browserd 自用的临时标签（如认证引导页）
// 走这条，免得几百毫秒的内部动作把镜像画面从用户正在看的标签上抢走。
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
		// 空 id 不能当成功返回：调用方拿它去 withTab("") 会连到"列表里第一个标签"，
		// 也就是用户正在用的那个页面，还会在上面白跑一轮；而 closeTab("") 什么也关不掉。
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
		// 录制跟的就是前台标签，让它立刻跟过去，别等下一次轮询——切标签后紧跟的那条
		// 命令几十毫秒就执行完了。见 record.go 的 notifyFrontChanged。
		// 在 frontMu 之外调用：notifyFrontChanged 要拿 recMu，不能嵌套持锁。
		notifyFrontChanged()
	}
}

func frontSnapshot() (string, uint64) {
	frontMu.Lock()
	defer frontMu.Unlock()
	return frontID, frontGen
}

// activateTab 把指定标签页在 Chrome 里前置（让 agent 的前台焦点与正在镜像的一致）。
func activateTab(id string) error {
	resp, err := cdpHTTP.Get(CDPBase + "/json/activate/" + id)
	if err != nil {
		return err
	}
	resp.Body.Close()
	tabOwners.touch(id) // 激活即"最近使用"，供 LRU 驱逐
	markFront(id)       // 记为最近前置，watcher 据此广播活跃标签（不依赖 /json 顺序）
	return nil
}

// call 发一条 CDP 命令并等待匹配 id 的响应（仅用于一次性专用连接）。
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
			continue // 事件(无 id)或其它响应，跳过
		}
		if r.Error != nil {
			return nil, fmt.Errorf("%s", r.Error.Message)
		}
		return r.Result, nil
	}
}

// withTab 临时连到某标签页的 CDP，执行 fn 后断开。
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

// tabHistory 按 delta（-1 后退 / +1 前进）走导航历史；到边界则静默不动。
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
