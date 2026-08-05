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
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
)

// CDPBase 是 Chrome 远程调试根地址，沙盒内固定本机端口。
var CDPBase = envOr("BLADE_CHROME_CDP", "http://127.0.0.1:9222")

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

var (
	browserAuthPath        = "/root/.blade/browser-auth.json"
	browserAuthOriginsPath = "/root/.blade/browser-auth-origins.json"
)

type browserAuthConfig struct {
	Token      string   `json:"token"`
	StorageKey string   `json:"storage_key"`
	URLs       []string `json:"urls"`
}

var (
	browserAuthMu          sync.Mutex
	browserAuthFingerprint [sha256.Size]byte
	// browserAuthSyncedOrigins：当前 fingerprint 下，已经成功发过 CDP 调用的 origin。
	// 原来是一个全局 bool（"是不是所有 origin 都同步完了"），粒度太粗——只要配置里
	// 有任何一个 origin 暂时没有标签打开，这个 bool 就永远是 false，导致已经成功
	// 的其它 origin 也被反复重新同步（每 100ms 一次，直到 2s 超时；常规 3s 轮询同样
	// 反复写）。改成按 origin 记录，已经成功的直接跳过，只重试还没成功的
	// （Codex review #1536 第三轮抓到的问题）。fingerprint 变了（配置内容变化）
	// 就整体清空重来。
	browserAuthSyncedOrigins map[string]struct{}
)

func resetBrowserAuthSync() {
	browserAuthMu.Lock()
	browserAuthSyncedOrigins = nil
	browserAuthMu.Unlock()
}

// syncBrowserAuth 把 provider 写入的当前用户认证状态同步到 API Origin 专属存储。
// Origin 包含端口，不会像 Cookie 一样被同主机的预览服务收到；Token 为空表示清除。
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
		// 配置内容变了（token 换了/URL 列表变了）：旧的"已同步 origin"记录对新配置
		// 不再有效，清空重来。
		browserAuthFingerprint = fingerprint
		browserAuthSyncedOrigins = nil
	}
	if browserAuthSyncedOrigins == nil {
		browserAuthSyncedOrigins = make(map[string]struct{})
	}

	var config browserAuthConfig
	if err := json.Unmarshal(raw, &config); err != nil {
		return fmt.Errorf("解析浏览器认证配置失败: %w", err)
	}
	config.Token = strings.TrimSpace(config.Token)
	config.StorageKey = strings.TrimSpace(config.StorageKey)
	if config.StorageKey == "" {
		config.StorageKey = "blade-sandbox-auth-token"
	}

	currentOrigins := make(map[string]struct{})
	for _, rawURL := range config.URLs {
		targetURL, err := normalizeBrowserAuthURL(rawURL)
		if err != nil {
			continue
		}
		currentOrigins[targetURL.Scheme+"://"+targetURL.Host] = struct{}{}
	}
	if len(currentOrigins) == 0 {
		return fmt.Errorf("浏览器认证配置没有有效 HTTP(S) 地址")
	}

	previousOrigins, err := loadBrowserAuthOrigins()
	if err != nil {
		return err
	}
	// staleUncleared：本轮想清理但没找到标签、真正没能清掉 token 的旧 origin。
	// Chrome profile 的 localStorage 不随标签关闭而消失——如果这里直接按
	// currentOrigins 覆盖持久化文件，这些清理失败的 origin 就从记录里彻底消失了，
	// 之后哪怕对应标签重新打开，也再没人知道该去清那个还留着的旧 token（Codex
	// review #1536 第一轮抓到的问题）。必须继续记着，等哪次真的找到标签、清理成功了
	// 才能从持久化文件里去掉。
	staleUncleared := make(map[string]struct{})
	for origin := range previousOrigins {
		if _, exists := currentOrigins[origin]; exists {
			continue
		}
		if _, done := browserAuthSyncedOrigins[origin]; done {
			continue // 上一轮已经清理成功，不用再发一次 CDP 调用
		}
		if findTabForOrigin(origin) == "" {
			staleUncleared[origin] = struct{}{}
			continue
		}
		if err := updateBrowserAuthStorage(origin, config.StorageKey, ""); err != nil {
			return err
		}
		browserAuthSyncedOrigins[origin] = struct{}{}
	}
	for origin := range currentOrigins {
		if _, done := browserAuthSyncedOrigins[origin]; done {
			continue // 上一轮已经写入成功，不用再发一次 CDP 调用（第三轮 review 抓到的问题）
		}
		// findTabForOrigin 找不到标签本身不是错误，只是"现在没什么可同步的"——
		// 不落错误日志，也不加入 browserAuthSyncedOrigins，下一轮继续重试。
		if findTabForOrigin(origin) == "" {
			continue
		}
		if err := updateBrowserAuthStorage(origin, config.StorageKey, config.Token); err != nil {
			return err
		}
		browserAuthSyncedOrigins[origin] = struct{}{}
	}
	toPersist := make(map[string]struct{}, len(currentOrigins)+len(staleUncleared))
	for origin := range currentOrigins {
		toPersist[origin] = struct{}{}
	}
	for origin := range staleUncleared {
		toPersist[origin] = struct{}{}
	}
	return saveBrowserAuthOrigins(toPersist)
}

// updateBrowserAuthStorage 把 token 写进指定 origin 的 localStorage。CDP 的
// DOMStorage.setDOMStorageItem 要求 securityOrigin 匹配某个"已经存在的 frame"——
// 之前这里用 withTab("") 无脑挑 Chrome /json 列表里排第一的标签，如果那个标签是
// browserd 自己的导航主页(/home，新标签默认打开的就是它)或任何别的 origin，CDP
// 会报 "Frame not found for the given storage id"，且只要"排第一的标签"一直不是
// 目标 origin，这个失败会持续复读，不会自愈。改成先在当前标签里找一个 URL 真的
// 匹配这个 origin 的，只在找到时才发 CDP 调用；没有匹配标签就是"暂时没什么可
// 同步的"，不是错误，不打日志，等下一轮（或对应标签真的打开后）自然成功。
func updateBrowserAuthStorage(origin, key, token string) error {
	id := findTabForOrigin(origin)
	if id == "" {
		return nil
	}
	return withTab(id, func(conn *cdp) error {
		storageID := map[string]any{
			"securityOrigin": origin,
			"isLocalStorage": true,
		}
		if token == "" {
			_, err := conn.call("DOMStorage.removeDOMStorageItem", map[string]any{
				"storageId": storageID,
				"key":       key,
			})
			return err
		}
		_, err := conn.call("DOMStorage.setDOMStorageItem", map[string]any{
			"storageId": storageID,
			"key":       key,
			"value":     token,
		})
		return err
	})
}

// findTabForOrigin 在当前打开的标签里找一个 URL 落在 origin(scheme://host[:port])
// 下的，返回其 target id；没有就返回空串。
func findTabForOrigin(origin string) string {
	for _, t := range listPages() {
		u, err := url.Parse(t.URL)
		if err != nil {
			continue
		}
		if u.Scheme+"://"+u.Host == origin {
			return t.ID
		}
	}
	return ""
}

func loadBrowserAuthOrigins() (map[string]struct{}, error) {
	origins := make(map[string]struct{})
	raw, err := os.ReadFile(browserAuthOriginsPath)
	if os.IsNotExist(err) {
		return origins, nil
	}
	if err != nil {
		return nil, err
	}
	var values []string
	if err := json.Unmarshal(raw, &values); err != nil {
		return nil, fmt.Errorf("解析浏览器认证 Origin 记录失败: %w", err)
	}
	for _, value := range values {
		if value = strings.TrimSpace(value); value != "" {
			origins[value] = struct{}{}
		}
	}
	return origins, nil
}

func saveBrowserAuthOrigins(origins map[string]struct{}) error {
	values := make([]string, 0, len(origins))
	for origin := range origins {
		values = append(values, origin)
	}
	sort.Strings(values)
	raw, err := json.Marshal(values)
	if err != nil {
		return err
	}
	return os.WriteFile(browserAuthOriginsPath, raw, 0o600)
}

func syncBrowserAuthBestEffort() error {
	if err := syncBrowserAuth(); err != nil {
		log.Printf("同步 Blade Agent 浏览器登录态失败: %v", err)
	}
	return nil
}

// syncBrowserAuthAfterNavigate 在标签导航到新 URL 后短暂重试同步。Page.navigate
// 只确认「导航已发起」，不确认新文档已经 commit——Chrome /json 上报的 url 字段
// 这时候大概率还是旧的，导航请求返回后立即同步一次基本还是会落空（findTabForOrigin
// 找不到匹配），跟完全不触发没有实质区别（Codex review #1536 第二轮抓到的问题）。
//
// 精确的修法是在同一条 CDP 连接上订阅 Page.frameNavigated 事件、等主 frame 真正
// 提交到目标 URL 再同步；但 cdp.call() 目前的实现是「发命令、等匹配 id 的响应、
// 其它消息一律丢弃」，事件到达时机还可能早于 navigate 的响应本身，要把这套换成
// 能同时处理响应与事件的读循环，复杂度和风险都明显更高。改成有限时间窗口内间隔
// 重试更简单：反正 syncBrowserAuth 本身就是 best-effort、可重复调用、内部有
// fingerprint 去重，多试几次代价很小；真的没配置认证同步（绝大多数场景）第一步
// 文件存在性检查就直接退出，零额外开销。异步执行，不拖慢标签导航/新建本身的响应。
// syncBrowserAuthAfterNavigate 只关心 targetURL 这一个具体 origin 是否同步成功——
// 不是笼统等"配置里所有 origin 都同步完"（那样任何一个 origin 暂时没标签打开，都会
// 让重试跑满整个超时窗口，即使这次导航要等的那个 origin 早就成功了，见 Codex review
// #1536 第三轮）。targetURL 解析不出 origin，或者这个 origin 压根不在当前认证配置
// 里（绝大多数普通网页导航），跟同步无关，直接返回，不进重试循环。
func syncBrowserAuthAfterNavigate(targetURL string) {
	origin := browserAuthOriginOf(targetURL)
	if origin == "" {
		return
	}
	if _, wanted := currentBrowserAuthOrigins()[origin]; !wanted {
		return
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		_ = syncBrowserAuthBestEffort()
		browserAuthMu.Lock()
		_, done := browserAuthSyncedOrigins[origin]
		browserAuthMu.Unlock()
		if done || time.Now().After(deadline) {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// browserAuthOriginOf 提取 targetURL 的 scheme://host 形式；不是合法 http(s) URL
// 时返回空串（不算错误——很多导航目标本来就不是 http(s)，比如 about:blank）。
func browserAuthOriginOf(targetURL string) string {
	u, err := normalizeBrowserAuthURL(targetURL)
	if err != nil {
		return ""
	}
	return u.Scheme + "://" + u.Host
}

// currentBrowserAuthOrigins 从认证配置文件解析出当前要处理的 origin 集合；文件不
// 存在或内容无效时返回 nil，不算错误——调用方按"没什么好等的"处理。
func currentBrowserAuthOrigins() map[string]struct{} {
	raw, err := os.ReadFile(browserAuthPath)
	if err != nil {
		return nil
	}
	var config browserAuthConfig
	if json.Unmarshal(raw, &config) != nil {
		return nil
	}
	origins := make(map[string]struct{})
	for _, rawURL := range config.URLs {
		if o := browserAuthOriginOf(rawURL); o != "" {
			origins[o] = struct{}{}
		}
	}
	return origins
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
		return syncBrowserAuthBestEffort()
	}
	launchMu.Lock()
	defer launchMu.Unlock()
	if alive() { // 双检：等锁期间可能已被别的请求拉起
		return syncBrowserAuthBestEffort()
	}
	procMu.Lock()
	running := chrome != nil && chrome.Process != nil
	procMu.Unlock()
	if running || time.Since(lastLaunch) < 12*time.Second {
		for i := 0; i < 30; i++ {
			if alive() {
				return syncBrowserAuthBestEffort()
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
	return syncBrowserAuthBestEffort()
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
	resp, err := http.Get(CDPBase + "/json/version")
	if err != nil {
		return false
	}
	resp.Body.Close()
	return resp.StatusCode == http.StatusOK
}

// browserUA 取 Chrome 原生 User-Agent，手机模式切回桌面时复位 UA 用
// （CDP 没有 clearUserAgentOverride，只能再 set 回默认值）。
func browserUA() string {
	resp, err := http.Get(CDPBase + "/json/version")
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
	resp, err := http.Get(CDPBase + "/json")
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
	u := newTabURL(rawURL)
	req, err := http.NewRequest(http.MethodPut, u, nil)
	if err != nil {
		return "", fmt.Errorf("构造新建标签页请求失败: %w", err)
	}
	resp, err := http.DefaultClient.Do(req)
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
	markFront(t.ID) // 新标签即前置，watcher 据此广播让面板跟到新标签
	if rawURL != "" {
		// 新标签直接带了目标 URL：如果正好是某个 SDK auth origin，短暂重试同步，
		// 别等下一次 ensureChrome（前端 3s 轮询 /tabs 间接触发）才想起来——SDK 页面
		// 的登录检查逻辑通常是页面一加载就读一次 localStorage，读到空就直接跳手动
		// 登录，等不到那几秒后的下一轮同步。异步执行，不拖慢这次创建标签的响应。
		go syncBrowserAuthAfterNavigate(rawURL)
	}
	return t.ID, nil
}

func closeTab(id string) error {
	resp, err := http.Get(CDPBase + "/json/close/" + id)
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
	resp, err := http.Get(CDPBase + "/json/activate/" + id)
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
	back, _, err := websocket.DefaultDialer.Dial(ws, nil)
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
	err := withTab(id, func(c *cdp) error {
		_, err := c.call("Page.navigate", map[string]any{"url": url})
		return err
	})
	if err == nil {
		// 同上：导航到目标 origin 后短暂重试同步，不等下一次 ensureChrome。异步执行，
		// 不拖慢这次导航请求的响应。
		go syncBrowserAuthAfterNavigate(url)
	}
	return err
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
