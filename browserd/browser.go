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
//
// DisableKeepAlives：不留 HTTP 连接池。CDP 端口上的连接数会被 hibernate.go 的
// cdpClientCount() 当成"有没有外部客户端在用"的信号（见 hibernateTick 注释）；
// 默认 keep-alive 会让 alive()/listPagesOK() 这类频繁调用在 Chrome 那头留一个
// 长期 ESTABLISHED 的连接，但它不属于 trackCDPConn 记的 ourCDPConns（那个只认
// WebSocket 连接），也不是真的"外部客户端"——不关掉的话，只要 browserd 自己
// 刚好查过一次 CDP，hibernateTick 就会把这个连接误判成账不上的外部访问，整轮
// 跳过，冻结节流形同虚设。回环连接本身握手代价可以忽略，不担心关掉 keep-alive
// 的性能影响。
var cdpHTTP = &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}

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
	defer trackCDPConn()()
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
// startupURL 是本轮 launch 唯一的中性占位页，供端口就绪后精确识别新建 target。
func launchArgs(exe, profile, startupURL string) []string {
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
		// 自签名 / 内网私有 CA 签发的 HTTPS 证书照常打开。私有化部署的客户内网
		// （OA、ERP、自建管理后台，以及本平台自己发布出去的应用）用自签名证书是
		// 常态，而无头 Chrome 没有"仍要继续"那张拦截页可点：navigate 直接以
		// net::ERR_CERT_AUTHORITY_INVALID 失败，标签页停在一片空白，用户只看到
		// "打不开"、拿不到任何原因。后端自己的 HTTP 客户端早已默认不校验证书
		// （llm/config.py 的 get_ssl_verify，SSL_VERIFY 默认 false，LLM、技能仓库、
		// 知识库都走它），浏览器是这条线上唯一还在拦的一环，这里对齐它。
		"--ignore-certificate-errors",
	}
	// headless_shell 二进制本身即无头（--headless 兼容无害）；完整版 Chrome 需要 --headless=new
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

// rememberStartupPage 按本次 launch 的唯一 URL 记录 Chrome 启动占位页。
// Chrome 的 /json/version 可能比初始 page 稍早就绪，短暂轮询避免漏记后又新建一页。
func rememberStartupPage(startupURL string) {
	setStartupPage("")
	for i := 0; i < 10; i++ {
		for _, page := range listPages() {
			if page.URL == startupURL {
				setStartupPage(page.ID)
				return
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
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
	startupURL := newStartupPageURL()
	cmd := exec.Command(exe, launchArgs(exe, profile, startupURL)...)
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
	writeChromePidFile(cmd.Process.Pid) // browserd 自己被重启后仍能找回它，见 Shutdown()
	// 收尸交给 reapChildren() 统一处理（见该函数注释：只收 Chrome 这一个进程组，
	// 不影响 ffmpeg 等其它子进程自己的 Cmd.Wait()）。这里只管等端口就绪，
	// 「chrome == nil」由 reapChildren() 在检测到本进程退出时清空。
	for i := 0; i < 50; i++ { // 最多等 5s
		if alive() {
			statusMu.Lock()
			profileUsed = profile
			statusMu.Unlock()
			rememberStartupPage(startupURL)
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

// chromePidFile 记录当前"自己拉起"的 Chrome 主进程 pid，供 browserd 自身被
// 重启后（self-heal/手动重启）仍能找回并关掉那个孤儿 Chrome——不然新进程实例
// 内存里的 chrome 变量是 nil，Shutdown() 无从下手：进程其实还在跑、占着 CPU，
// 但 ShutdownHandler 会误报"本来就没在运行"。只在 launchChrome() 里写，真正
// 外部、非 browserd 拉起的 Chrome（生命周期不归 browserd 管，不能碰）天然不会
// 出现在这个文件里，见 findOrphanedChromePid 注释。
var chromePidFile = "/tmp/blade-chrome-owned.pid"

func writeChromePidFile(pid int) {
	_ = os.WriteFile(chromePidFile, []byte(strconv.Itoa(pid)), 0o600)
}

func clearChromePidFile() {
	_ = os.Remove(chromePidFile)
}

// findOrphanedChromePid 读回上一个 browserd 实例落盘的 pid，校验它是不是仍然是
// 我们认识的那个 Chrome（cmdline 里带我们固定塞的 remote-debugging-port，防止
// pid 被系统回收复用给别的无关进程）后才返回，否则返回 0。
//
// 不因为设了 BLADE_CHROME_CDP 就提前放弃：这个 env 只是让 CDPBase/cdpPort()
// 指到一个非默认端口，不代表 Chrome 一定是外部生命周期——有的沙盒场景会用它
// 给 browserd 自己拉起的 Chrome 指定端口，browserd 重启后仍然要能凭 pid 文件
// 找回并关掉自己拉起的孤儿。chromePidFile 只在 launchChrome() 里写（见该函数
// 注释），真正外部、非 browserd 拉起的 Chrome 天然不会出现在这个文件里，下面
// 的 pid+cmdline 校验本身就足够分清"是不是我们拉的"，不需要靠 env 是否设置
// 这种粗粒度的启发式再加一层，加了反而会在前一种场景下漏关自己的孤儿进程。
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

// browserCloseBudget 是"CDP Browser.close 往返 + 等进程真的退出"这一整套优雅
// 关闭尝试的总预算，超出直接放弃转 SIGKILL——不能让它借用 cdpHTTP（10s）/
// cdpDialer（10s 握手）/ call()（5s 读）这几个各自独立的超时叠加到 15s+。
// chrome-cli 的 shutdown_verb 等 /shutdown 响应本身只给了 10s（见
// chrome-cli/chrome shutdown_verb），CDP 卡死（Chrome 活着但不应答）时如果
// Shutdown() 自己先把这 10s 耗光，chrome-cli 会先超时收到假的"浏览器服务不可
// 达"，其实 browserd 还在正常关闭——这个预算必须明显小于那个 10s 才有意义。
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

// processAlive 用 kill -0 探活，不消费退出状态（哪个 goroutine 能 wait 这个 pid
// 见 reapChildren() 注释）。
func processAlive(pid int) bool {
	process, err := os.FindProcess(pid)
	if err != nil {
		return false
	}
	return process.Signal(syscall.Signal(0)) == nil
}

// killChromeGroup 硬杀 Chrome 整个进程组，Browser.close 走不通或超时时的兜底。
// 直接用 -pid 而不是先 syscall.Getpgid(pid) 查出来再杀：这个函数唯一的两个调用
// 来源（chrome.Process.Pid 和 findOrphanedChromePid()）最终都来自 launchChrome()
// 里 Setpgid:true 拉起的同一个 Chrome 主进程，pid 本身就是组长、天然等于自己的
// pgid（见 launchArgs 调用处注释）。如果反过来先查 Getpgid 再杀，一旦传进来的
// pid 不是组长（比如测试里没设 Setpgid 的假进程，会继承调用方自己的进程组），
// 就会把 -Getpgid(pid) 解出的那个更大的组一锅端，误杀不相关的进程——曾经真的
// 因为这样把跑测试的 go test 自己都杀掉过。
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
	// 从这里到真正 Shutdown() 之间跟 NewTab/ClaimTab 互斥，见 shutdownGuardMu
	// 注释——不然这次检查刚放行，别的会话的新标签就插进来，紧接着被一并关掉。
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
	// 真正杀之前在锁内再查一次 viewers、录制和接管：Shutdown() 现在优先走 CDP
	// 优雅关闭，期间会有真实的网络往返（至多 browserCloseBudget），比之前纯
	// 信号量级的硬杀多出一个可观的窗口——镜像面板/chrome record start 在这段
	// 时间内新连上来的观看端、新开始的录制，最上面那几次锁外检查是看不到的
	// （StreamHandler 的 viewers.Add、RecordStart 的 recActive 登记都不经过
	// shutdownGuardMu），这里加锁重查就够收窄到几乎无害的量级——RecordStart
	// 真正登记进 recActive 之前还有 ensureChrome/activateTab/建目录这几步网络
	// 和文件系统调用垫着，不可能挤进"这次复查"到"下面调用 Shutdown()"之间那
	// 几条语句的窗口，不需要反过来让 StreamHandler/RecordStart 也去抢这把锁。
	// ManualControlStart 是例外：它本身就抢 shutdownGuardMu（见 human_control.go
	// 的注释），跟这次 shutdown 的临界区天然互斥，不存在"锁外新发生、这里复查
	// 看不到"的问题——接管检查排在锁内复查的第一条就是为它准备的。
	// wasRunning 取 Shutdown() 自己的返回值，不能用 ownedChromeRunning() 预判——
	// 后者只认"这个进程实例自己拉起的"，browserd 中途被重启过（self-heal/手动
	// 重启）时会误判为 false，谎称"本来就没在运行"，其实孤儿 Chrome 还在占 CPU。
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

// ownedChromeRunning 报告是否有「本进程拉起且仍在运行」的 Chrome。
func ownedChromeRunning() bool {
	procMu.Lock()
	defer procMu.Unlock()
	return chrome != nil && chrome.Process != nil
}

// chromeMightBeRunning 报告"有没有可能存在一个 Chrome 进程"——本进程拉起的、
// 或者上一个 browserd 实例拉起后自己被重启丢了句柄的孤儿，都算。跟
// ownedChromeRunning 不同，这个不依赖 CDP/网络可达性，纯粹查进程/pid 文件，
// Chrome 卡住答不上 /json 也不影响这里的判断。供 otherSessionOwnsTabs 用：
// 如果连这一步都是"没有"，压根不存在"别的会话在用共享 Chrome"这回事，不该
// 被 CDP 查询失败的 fail-closed 逻辑误伤成"拒绝"——那种情况下 Shutdown()
// 本来就会走到"没什么好关的"这条无害空操作分支。
func chromeMightBeRunning() bool {
	return ownedChromeRunning() || findOrphanedChromePid() > 0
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
// 查询失败（连不上/解析失败）跟"真的一个标签都没有"一样返回空列表——大多数
// 调用方（/tabs 展示、常规操作）不需要区分，Chrome 连不上时展示"空"本来就是
// 合理的降级。需要区分"没有"和"查不清楚"的场景（比如 ShutdownHandler 判断
// 有没有别的会话在用）用 listPagesOK。
func listPages() []target {
	pages, _ := listPagesOK()
	return pages
}

// listPagesOK 同 listPages，但额外报告这次查询本身有没有成功。ok=false 时
// 调用方不能把它当成"确认没有标签"——尤其是拿它做安全判断的场景（有没有别的
// 会话在用共享 Chrome），CDP 查询失败时必须能区分出来走保守路径，不然一次
// 网络抖动/CDP 响应短暂卡住就能悄悄绕过跨会话保护。
func listPagesOK() (pages []target, ok bool) {
	resp, err := cdpHTTP.Get(CDPBase + "/json")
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

// shutdownGuardQueryBudget 是 otherSessionOwnsTabs 挂在 chrome shutdown 请求路径
// 上那次 CDP 查询的预算，明显小于 cdpHTTP 全局的 10s。CDP 卡死（Chrome 活着但
// /json 不回包）时，这次查询如果借用全局的 10s 超时，chrome-cli 的
// shutdown_verb 只给 /shutdown 响应等 10s（见 chrome-cli/chrome）——查询本身就
// 把预算耗光的话，agent 会先超时收到一句笼统的"浏览器服务不可达"，永远看不到
// ShutdownHandler 真正想给的、更有用的"有别的会话在用、带 --confirm 重试"这条
// 拒绝理由。跟 closeBrowserGracefully 同样的做法：查询放进 goroutine，用 select
// 卡住等待，预算到点直接按查询失败处理（fail-closed，语义不变）。
const shutdownGuardQueryBudget = 4 * time.Second

// listPagesOKBounded 同 listPagesOK，但用 budget 卡住等待上限；超时按查询失败
// （ok=false）处理，调用方据此走保守路径。那个内部 goroutine 会在自己触发的
// cdpHTTP 超时后独立收尾，不影响这里提前返回。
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
