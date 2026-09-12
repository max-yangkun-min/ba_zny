// 访问鉴权：堵住「同宿主其他沙盒经 bridge 网络直连 :9224」的旁路，边界照抄
// browserd/auth.go（design.md 第 10 节：跟 chrome-cli 访问 browserd 的信任边界一致）。
//
// appmirrord 与 browserd 的 Chrome 同处一个沙盒容器：
//   - loopback（容器内自己人）：computer CLI、健康检查 curl，全部直放——别的
//     沙盒摸不到本容器的 loopback（network namespace 隔离）；
//   - 非 loopback（宿主代理 or 潜在攻击者）：必须携带启动时生成的随机 token
//     （X-Appmirrord-Token 头或 ?token= 参数），常数时间比较，不带/不对一律 403。
//
// 网页发起请求的剔除同样保留：browserd 镜像出来的 Chrome 页面也在这个容器的
// loopback 网络里，理论上能对 :9224 发 no-CORS 请求，把 /internal/launch 这种
// 有副作用的接口当 CSRF 目标打。浏览器对跨源请求必带 Origin/Sec-Fetch-Site，
// CLI/curl 都不带，据此把网页发起的请求从 loopback 白名单里剔除。
//
// 「loopback = 容器内自己人」这条边界，是从单目标时代（一个容器同一时刻只服务
// 一个 session）继承下来的。这次重写按 session_id 隔离多目标之后前提不再
// 成立：同一个持久容器可能同时跑着好几个 session 各自的项目代码（不可信输入，
// 见 AGENTS.md），loopback 网络命名空间是共享的，任意 session 都能在请求里
// 把 session_id 填成别的 session，冒充它操作目标（Codex review 指出）。
//
// per-session token 是宿主侧生成并持久保存的真随机值，只通过 docker exec 的
// 单次 environment 参数交付给对应 session 自己的 computer CLI 执行环境——
// 不写进容器文件系统（沙盒容器内所有进程含项目代码都是 root，任何写进容器
// 文件里的秘密都能被同容器内别的 session 直接读到，见 server/deps.py 头
// 注释）。appmirrord 自己不持久化 per-session 状态，靠宿主侧调用下面这个
// 注册接口显式告知；这个接口本身不走 loopback 白名单，无条件要求全局
// token，不能被同容器内别的 loopback 调用方冒充宿主抢注。
//
// 全局 token 由宿主侧持久保存：启动 appmirrord 之前生成好，通过启动命令的
// environment 参数传入（见 _docker_appmirrord.py）；它不落到沙盒文件系统，
// appmirrord 只读取、不再自己生成或读写文件。残留风险：这个全局 token 是 appmirrord
// 自己的进程环境变量，理论上能被同容器内其它 root 进程通过 /proc/<pid>/
// environ 读到——这是"同容器所有代码共享一个 root 身份"这个模型本身的
// 局限，读到它也无法反推出任何具体 session 的 per-session token（不再是
// 可推导关系），最多只能去抢注一个宿主侧还没来得及注册的 session，这个
// 窗口由宿主侧在 session 刚创建时抢先注册来压缩到最小。
package main

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"log"
	"net"
	"net/http"
	"sync"
)

var globalToken = loadGlobalToken()

func globalTokenFingerprint() string {
	sum := sha256.Sum256([]byte(globalToken))
	return hex.EncodeToString(sum[:])
}

// loadGlobalToken 优先用宿主侧启动 appmirrord 时传入的 APPMIRRORD_TOKEN——
// 生产环境下宿主侧总会传（见 _docker_appmirrord.py 头注释），这里不落盘、
// 不做任何缓存。没传（脱离宿主单独手动跑这个二进制调试）时在内存里生成一个
// 随机值兜底，打印出来供人工从命令行里拿到，同样不落盘。
func loadGlobalToken() string {
	if tok := envOr("APPMIRRORD_TOKEN", ""); tok != "" {
		return tok
	}
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		log.Fatalf("生成鉴权 token 失败: %v", err)
	}
	tok := hex.EncodeToString(buf)
	log.Printf("未从 APPMIRRORD_TOKEN 拿到宿主侧生成的 token，本进程内临时生成一个（仅供脱离宿主手动调试）: %s", tok)
	return tok
}

// bootID 每次进程启动各生成一份、只在内存里存在，/health 会带上它（见
// main.go handleHealth）。sessionTokens 这张登记表只在进程存活期间有效，
// 重启（不管是自愈重启还是二进制升级触发的重启）之后是空的——宿主侧靠
// 这个值判断"appmirrord 是不是换了一个新实例"：变了就知道自己缓存的
// per-session token 已经失效，需要重新走一遍注册（见 _docker_appmirrord.py
// 头注释），不会一直拿着一个新实例根本不认识的旧 token 反复被 403。
var bootID = generateBootID()

func generateBootID() string {
	buf := make([]byte, 8)
	if _, err := rand.Read(buf); err != nil {
		log.Fatalf("生成 boot id 失败: %v", err)
	}
	return hex.EncodeToString(buf)
}

// sessionTokens 是 session_id -> 宿主侧生成的随机 per-session token 的内存
// 映射，只在这个进程存活期间有效，appmirrord 重启后需要宿主侧重新注册
// （host/_docker_appmirrord.py 的 _ensure_appmirrord_alive 检测到 bootID 变了
// 会这么做，见该文件头注释）。不持久化到任何地方——这正是要堵住的那条
// "容器内文件可读"漏洞的根本对策。
var (
	sessionTokensMu sync.Mutex
	sessionTokens   = map[string]string{}
)

// registerSessionToken 只允许"首次登记"或者"用同一个值重复登记"（幂等），
// 已经登记过、且这次带的是不同值时拒绝——不能无条件覆盖。全局 token 本身
// 仍然可能被同容器内其它 root 进程通过 /proc/<pid>/environ 读到（见本文件
// 头注释，这是当前信任模型下无法完全消除的残留），如果覆盖不设限，拿到
// 全局 token 的攻击者不需要赶在宿主侧注册之前抢注——随时都能拿它把某个
// session 已经登记过的 token 换成自己选的值，重新夺回对那个 session 的
// 控制权，不再只是"抢注册窗口"这种更窄的风险（Codex review 指出）。这条
// 限制不影响宿主侧在 appmirrord 真正重启后的合法重新注册——重启后这张表
// 是空的，"首次登记"分支照常放行。
func registerSessionToken(sessionID, token string) bool {
	sessionTokensMu.Lock()
	defer sessionTokensMu.Unlock()
	if existing, ok := sessionTokens[sessionID]; ok {
		return existing == token
	}
	sessionTokens[sessionID] = token
	return true
}

func validSessionToken(sessionID, token string) bool {
	sessionTokensMu.Lock()
	want, ok := sessionTokens[sessionID]
	sessionTokensMu.Unlock()
	if !ok {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(token), []byte(want)) == 1
}

// registerSessionTokenPath 这个接口本身就是 per-session token 信任链的起点，
// 不能走下面 requireAuth 的 loopback 白名单——沙盒里任何 loopback 进程如果
// 也能调用它，就能给自己随便挑一个 session_id 注册 token，绕过按 session
// 校验的整个机制。只有宿主侧（经容器发布端口访问，天然是非 loopback）才
// 应该能调用，因此无条件要求全局 token，不区分 loopback。
const registerSessionTokenPath = "/internal/register-session-token"

func requireAuth(token string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == registerSessionTokenPath {
			if !validGlobalToken(r, token) {
				http.Error(w, "forbidden", http.StatusForbidden)
				return
			}
			next.ServeHTTP(w, r)
			return
		}
		if isLoopback(r.RemoteAddr) && !isBrowserOriginated(r) {
			// 见本文件头注释：非空 session 查询参数意味着这次请求要操作
			// 某个具体 session 的目标，必须额外证明自己知道宿主侧给这个
			// session 注册的 per-session token，不能只凭"我在 loopback
			// 网络里"就放行——同一个持久容器现在可能同时跑着别的 session
			// 不可信的项目代码。没带 session 参数的请求（/health 这类跟
			// 具体 session 无关的）维持原有的 loopback 全放行，不受这条
			// 校验影响。
			//
			// 返回结构化的 apiError（跟其它接口一致），Retryable: true——
			// 全新沙盒里第一条命令如果恰好在宿主侧完成 session token 注册
			// 之前就发出，会撞上这条校验失败，标成可重试让 computer CLI
			// 已有的重试逻辑（cmd/computer/interact.go 的 ensureAlive）
			// 自动重试，不需要 agent 自己判断要不要再试一次（Codex review
			// 指出这是真实会碰到的时序窗口，不是纯理论场景）。
			if sessionID := r.URL.Query().Get("session"); sessionID != "" {
				got := r.Header.Get("X-Appmirrord-Session-Token")
				if !validSessionToken(sessionID, got) {
					writeError(w, http.StatusForbidden, &apiError{
						Message:   "session token 缺失或不正确，appmirrord 可能还没来得及为这个会话完成注册",
						Code:      "session_token_required",
						Retryable: true,
					})
					return
				}
			}
			next.ServeHTTP(w, r)
			return
		}
		if !validGlobalToken(r, token) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func validGlobalToken(r *http.Request, token string) bool {
	got := r.Header.Get("X-Appmirrord-Token")
	if got == "" {
		got = r.URL.Query().Get("token")
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(token)) == 1
}

func isBrowserOriginated(r *http.Request) bool {
	if r.Header.Get("Origin") != "" {
		return true
	}
	if sfs := r.Header.Get("Sec-Fetch-Site"); sfs != "" && sfs != "none" {
		return true
	}
	return false
}

func isLoopback(remoteAddr string) bool {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		return false
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}
