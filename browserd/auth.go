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
