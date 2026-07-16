// 访问鉴权：堵住「同宿主其他沙盒经 bridge 网络直连 :9223」的旁路。
//
// browserd 在容器内监听所有接口（宿主发布端口需要），Docker 默认 bridge 网络下
// 同一 bridge 上的其他容器可以直连本容器 IP:9223，绕过后端代理的会话鉴权。
// 边界按连接来源分两类：
//   - loopback（容器内自己人）：Chrome 加载 /home、chrome-cli、健康检查 curl，
//     全部直放——别的沙盒摸不到本容器的 loopback（network namespace 隔离）；
//   - 非 loopback（宿主代理 or 潜在攻击者）：必须携带启动时生成的随机 token
//     （X-Browserd-Token 头或 ?token= 参数），常数时间比较，不带/不对一律 403。
//
// token 由 browserd 首次启动时生成并落盘（0600），路径可用 BROWSERD_TOKEN_FILE
// 覆盖。后端注入方在启动 browserd 后 exec 读取该文件、存宿主侧，代理请求时带上。
// 文件在容器内，别的沙盒读不到；宿主侧副本沙盒改不了。
package main

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
)

var tokenFile = envOr("BROWSERD_TOKEN_FILE", "/tmp/blade-browserd.token")

// loadOrCreateToken 读取既有 token；不存在则生成 32 hex 随机串并落盘。
// 落盘失败（只读文件系统等）时仍返回内存 token——本进程照常受保护，
// 只是重启后会换新（后端每次 ensure 都重新读文件，能跟上）。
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

// requireAuth 包装整个 mux：loopback 且非网页发起的请求直放，其余校验 token。
//
// loopback 免 token 只给本机 CLI/curl（chrome-cli、健康检查——它们不带 Origin/
// Sec-Fetch 头）。镜像 Chrome 里打开的不可信网页也在 loopback 上，能对 :9223 发
// no-CORS POST/表单提交伪造 /tabs 等变更（CSRF：响应被 SOP 挡住，但副作用照发，
// 可刷开/挤掉用户标签）。这类跨源请求浏览器一定带 Origin（或 Sec-Fetch-Site 非
// none），据此把它们从 loopback 白名单里剔除、退回 token 校验（网页拿不到 token）。
func requireAuth(token string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if isLoopback(r.RemoteAddr) && !isBrowserOriginated(r) {
			next.ServeHTTP(w, r)
			return
		}
		got := r.Header.Get("X-Browserd-Token")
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

// isBrowserOriginated 判断请求是否由网页发起（而非本机 CLI/curl）。浏览器对跨源
// 请求必带 Origin；现代浏览器对所有 fetch/导航都带 Sec-Fetch-Site，且值为 none 只
// 出现在用户直接导航（如 Chrome 加载 browserd 自己的 /home），不会是网页脚本发的
// 跨源请求。CLI/curl 两者都不带。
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
