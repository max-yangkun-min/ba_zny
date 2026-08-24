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
// 一个 session 的镜像目标）继承下来的——那时 loopback 网络里除了这个 session
// 自己的 computer CLI，没有别的进程会去碰 appmirrord。这次重写按 session_id
// 隔离多目标之后，这个前提不再成立：同一个持久容器可能同时跑着好几个 session
// 各自的项目代码，而项目代码本身是不可信输入（AGENTS.md）——loopback 网络
// 命名空间是同一个，session A 里跑的任意代码现在都能直连 :9224，在请求里把
// session_id 填成 session B，观察、替换甚至杀掉 session B 的目标（Codex
// review 指出）。
//
// 堵住的办法：给每个 session_id 派生一个只有它自己拿得到的 per-session
// token（sessionToken，见下方），loopback 请求只要带了非空的 session
// 查询参数就必须额外证明自己知道这个 session 对应的 token；不带 session
// 参数的请求（比如 /health）语义上跟具体 session 无关，继续沿用原来的
// loopback 全放行。这个 token 是 appmirrord 自己生成的全局 token 派生出来的
// HMAC，appmirrord 端不需要额外持有任何状态、不需要新增注册接口——宿主侧
// 本来就已经在读这个全局 token（转发 /stream 等非 loopback 请求要用，见
// session_app_mirror.py 的 read_appmirrord_token），用同一份派生算法
// （HMAC-SHA256(全局 token, session_id)）就能算出跟这里一致的 per-session
// token，注入进这个 session 自己的 computer CLI 执行环境（BLADE_APPMIRRORD_
// SESSION_TOKEN，见 server/deps.py 的 compose_blade_cli_env）。session A
// 的环境里只有 session A 自己的 token，算不出 session B 的（HMAC 单向，且
// 不知道 session B 这个 key 本身就求不出对应的 MAC 值），从根上堵住跨
// session 伪造。
package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
)

var tokenFile = envOr("APPMIRRORD_TOKEN_FILE", "/tmp/blade-appmirrord.token")

func loadOrCreateToken() string {
	if data, err := os.ReadFile(tokenFile); err == nil {
		if tok := string(trimSpace(data)); tok != "" {
			return tok
		}
	}
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		log.Fatalf("生成鉴权 token 失败: %v", err)
	}
	tok := hex.EncodeToString(buf)
	_ = os.MkdirAll(filepath.Dir(tokenFile), 0o700)
	if err := os.WriteFile(tokenFile, []byte(tok+"\n"), 0o600); err != nil {
		log.Printf("token 落盘失败（%v），仅本进程内有效", err)
	}
	return tok
}

func trimSpace(b []byte) []byte {
	for len(b) > 0 && (b[len(b)-1] == '\n' || b[len(b)-1] == '\r' || b[len(b)-1] == ' ') {
		b = b[:len(b)-1]
	}
	return b
}

// sessionToken 从 appmirrord 自己的全局 token 派生出某个 session 专属的
// 校验值。纯函数、appmirrord 端不用为此另外持久化任何状态——宿主侧只要知道
// 同一个全局 token（本来就需要，用来发非 loopback 请求），就能独立算出跟
// 这里完全一致的值，不需要一次额外的"注册"往返。
func sessionToken(globalToken, sessionID string) string {
	mac := hmac.New(sha256.New, []byte(globalToken))
	mac.Write([]byte(sessionID))
	return hex.EncodeToString(mac.Sum(nil))
}

func requireAuth(token string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if isLoopback(r.RemoteAddr) && !isBrowserOriginated(r) {
			// 见本文件头注释：非空 session 查询参数意味着这次请求要操作某个
			// 具体 session 的目标，必须额外证明自己知道这个 session 的
			// per-session token，不能只凭"我在 loopback 网络里"就放行——
			// 同一个持久容器现在可能同时跑着别的 session 不可信的项目代码。
			// 没带 session 参数的请求（/health 这类跟具体 session 无关的）
			// 维持原有的 loopback 全放行，不受这条新校验影响。
			if sessionID := r.URL.Query().Get("session"); sessionID != "" {
				got := r.Header.Get("X-Appmirrord-Session-Token")
				want := sessionToken(token, sessionID)
				if subtle.ConstantTimeCompare([]byte(got), []byte(want)) != 1 {
					http.Error(w, "forbidden", http.StatusForbidden)
					return
				}
			}
			next.ServeHTTP(w, r)
			return
		}
		got := r.Header.Get("X-Appmirrord-Token")
		if got == "" {
			got = r.URL.Query().Get("token")
		}
		if subtle.ConstantTimeCompare([]byte(got), []byte(token)) != 1 {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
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
