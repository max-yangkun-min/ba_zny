package server

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/admission"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestOwnerRoutingSharesGlobalBudgetAndReleasesFullResponse(t *testing.T) {
	for _, cancelRequests := range []bool{false, true} {
		t.Run(fmt.Sprintf("cancel=%v", cancelRequests), func(t *testing.T) {
			database := newSessionRouteTestDB(t)
			finish := make(chan struct{})
			unblock := sync.OnceFunc(func() { close(finish) })
			defer unblock()
			blocking := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.HasSuffix(r.URL.Path, "/browser/stream") {
					conn, rw, err := w.(http.Hijacker).Hijack()
					if err != nil {
						t.Error(err)
						return
					}
					defer conn.Close()
					_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
					_ = rw.Flush()
					_, _ = io.Copy(io.Discard, conn)
					return
				}
				if r.Header.Get("X-Test-Held") == "true" {
					_, _ = w.Write([]byte("first"))
					w.(http.Flusher).Flush()
					select {
					case <-finish:
					case <-r.Context().Done():
					}
				}
				_, _ = w.Write([]byte("last"))
			})
			ownerA := httptest.NewServer(blocking)
			defer ownerA.Close()
			ownerB := httptest.NewServer(blocking)
			defer ownerB.Close()
			for id, target := range map[string]string{"remote-a": ownerA.URL, "remote-b": ownerB.URL} {
				if _, err := database.Exec("INSERT INTO session_service_routes VALUES (?, ?)", id, target); err != nil {
					t.Fatal(err)
				}
			}
			owner := &sessionOwnerProxy{db: database, driver: sessions.SQLite, currentURL: "http://source:8020"}
			handler := routerWithOwner([]route{{path: "/api/sessions/{session_id}/work", methods: []string{"GET"}, handler: blocking}}, nil, false, owner)
			// 按当前 ordinary 预算填满，不写死数量：预算变了的话，写死的循环数
			// 不再能撞到上限，测试会以超时而不是断言失败收场。缓冲必须同尺寸：
			// 响应结束时往里写，缓冲满了会把请求本身堵死。
			ordinaryBudget := admission.OrdinaryTotal()
			completed := make(chan struct{}, ordinaryBudget)
			source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("X-Test-Held") == "true" {
					defer func() { completed <- struct{}{} }()
				}
				handler.ServeHTTP(w, r)
			}))
			defer source.Close()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			var responses []*http.Response
			defer func() {
				for _, resp := range responses {
					_ = resp.Body.Close()
				}
			}()
			for i := 0; i < ordinaryBudget; i++ {
				id := "remote-a"
				if i == 0 {
					id = "local"
				} else if i%2 == 0 {
					id = "remote-b"
				}
				req, _ := http.NewRequestWithContext(ctx, "GET", source.URL+"/api/sessions/"+id+"/work", nil)
				req.Header.Set("X-Test-Held", "true")
				req.Header.Set("Authorization", fmt.Sprintf("Bearer user-%d", i))
				req.Header.Set("X-User-ID", "forged-user")
				resp, err := source.Client().Do(req)
				if err != nil {
					t.Fatal(err)
				}
				responses = append(responses, resp)
				if resp.StatusCode != 200 {
					t.Fatalf("request %d status=%d (local must not charge twice)", i, resp.StatusCode)
				}
			}
			// No routing DB connection is available. Overflow must reject before lookup.
			conn, err := database.Conn(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			requestCtx, requestCancel := context.WithTimeout(context.Background(), 2*time.Second)
			req, _ := http.NewRequestWithContext(requestCtx, "GET", source.URL+"/api/sessions/remote-a/work", nil)
			req.Header.Set("Upgrade", "websocket") // A forged header cannot escape ordinary.
			req.Header.Set("Connection", "Upgrade")
			req.Header.Set("X-Admission-Bypass", "true")
			resp, err := source.Client().Do(req)
			requestCancel()
			_ = conn.Close()
			if err != nil {
				t.Fatal(err)
			}
			_ = resp.Body.Close()
			if resp.StatusCode != 429 || resp.Header.Get("Retry-After") != "1" {
				t.Fatalf("overflow=%d", resp.StatusCode)
			}
			// An actual supported raw WS upgrade remains available in the separate pool.
			ws, err := net.DialTimeout("tcp", strings.TrimPrefix(source.URL, "http://"), 2*time.Second)
			if err != nil {
				t.Fatal(err)
			}
			_ = ws.SetDeadline(time.Now().Add(2 * time.Second))
			_, _ = fmt.Fprintf(ws, "GET /api/sessions/remote-a/browser/stream HTTP/1.1\r\nHost: test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
			upgraded, err := http.ReadResponse(bufio.NewReader(ws), nil)
			_ = ws.Close()
			if err != nil {
				t.Fatal(err)
			}
			if upgraded.StatusCode != 101 {
				t.Fatalf("supported transport consumed ordinary: %d", upgraded.StatusCode)
			}
			if cancelRequests {
				cancel()
			} else {
				unblock()
			}
			for _, resp := range responses {
				_, _ = io.Copy(io.Discard, resp.Body)
				_ = resp.Body.Close()
			}
			for i := 0; i < ordinaryBudget; i++ {
				select {
				case <-completed:
				case <-time.After(2 * time.Second):
					t.Fatal("lease not released")
				}
			}
			resp, err = source.Client().Get(source.URL + "/api/sessions/remote-b/work")
			if err != nil {
				t.Fatal(err)
			}
			_ = resp.Body.Close()
			if resp.StatusCode != 200 {
				t.Fatalf("capacity did not recover: %d", resp.StatusCode)
			}
		})
	}
}

func TestOwnerGatewayPreservesNonSessionDevelopmentFallback(t *testing.T) {
	database := newSessionRouteTestDB(t)
	owner := &sessionOwnerProxy{db: database, driver: sessions.SQLite, currentURL: "http://source"}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	defer upstream.Close()
	target, _ := url.Parse(upstream.URL)
	handler := routerWithOwner(nil, newCORSStrippingReverseProxy(target), false, owner)
	// A broken routing store is irrelevant to the non-session development fallback.
	_ = database.Close()
	result := httptest.NewRecorder()
	handler.ServeHTTP(result, httptest.NewRequest("GET", "/dev-only", nil))
	if result.Code != 204 {
		t.Fatalf("fallback changed: %d", result.Code)
	}
}

func TestSessionStreamsStayBoundedWithoutOwnerRouting(t *testing.T) {
	for _, nilOwner := range []bool{true, false} {
		t.Run(fmt.Sprintf("nil-owner=%v", nilOwner), func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/dev-only" {
					w.WriteHeader(204)
					return
				}
				conn, rw, err := w.(http.Hijacker).Hijack()
				if err != nil {
					t.Error(err)
					return
				}
				defer conn.Close()
				_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
				_ = rw.Flush()
				_, _ = io.Copy(io.Discard, conn)
			}))
			defer upstream.Close()
			target, _ := url.Parse(upstream.URL)
			var owner *sessionOwnerProxy
			if !nilOwner {
				owner = &sessionOwnerProxy{}
			}
			handler := routerWithOwner(nil, newCORSStrippingReverseProxy(target), false, owner)
			completed := make(chan struct{}, 64)
			source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("X-Test-Held") == "true" {
					defer func() { completed <- struct{}{} }()
				}
				handler.ServeHTTP(w, r)
			}))
			defer source.Close()
			var peers []net.Conn
			defer func() {
				for _, peer := range peers {
					_ = peer.Close()
				}
			}()
			// Repeat after closing the first generation: all 64 leases must be reusable.
			for generation := 0; generation < 2; generation++ {
				peers = nil
				for i := 0; i < 64; i++ {
					peer, err := net.DialTimeout("tcp", strings.TrimPrefix(source.URL, "http://"), 2*time.Second)
					if err != nil {
						t.Fatal(err)
					}
					peers = append(peers, peer)
					_ = peer.SetDeadline(time.Now().Add(5 * time.Second))
					kind := "browser"
					if i%2 == 1 {
						kind = "app-mirror"
					}
					_, _ = fmt.Fprintf(peer, "GET /api/sessions/s/%s/stream HTTP/1.1\r\nHost: test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nX-Test-Held: true\r\n\r\n", kind)
					response, err := http.ReadResponse(bufio.NewReader(peer), nil)
					if err != nil {
						t.Fatal(err)
					}
					if response.StatusCode != 101 {
						t.Fatalf("generation %d connection %d: %d", generation, i, response.StatusCode)
					}
				}
				request, _ := http.NewRequest("GET", source.URL+"/api/sessions/s/browser/stream", nil)
				request.Header.Set("Connection", "Upgrade")
				request.Header.Set("Upgrade", "websocket")
				response, err := source.Client().Do(request)
				if err != nil {
					t.Fatal(err)
				}
				_ = response.Body.Close()
				if response.StatusCode != 429 || response.Header.Get("Retry-After") != "1" {
					t.Fatalf("65th stream: status=%d", response.StatusCode)
				}
				// A fake Upgrade header must not make other dev fallback paths use this pool.
				request, _ = http.NewRequest("GET", source.URL+"/dev-only", nil)
				request.Header.Set("Connection", "Upgrade")
				request.Header.Set("Upgrade", "websocket")
				response, err = source.Client().Do(request)
				if err != nil {
					t.Fatal(err)
				}
				_ = response.Body.Close()
				if response.StatusCode != 204 {
					t.Fatalf("ordinary fallback changed: %d", response.StatusCode)
				}
				for _, peer := range peers {
					_ = peer.Close()
				}
				for i := 0; i < 64; i++ {
					select {
					case <-completed:
					case <-time.After(2 * time.Second):
						t.Fatal("closed stream did not finish its lease")
					}
				}
			}
		})
	}
}
