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

func requireAuth(token string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if isLoopback(r.RemoteAddr) && !isBrowserOriginated(r) {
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
