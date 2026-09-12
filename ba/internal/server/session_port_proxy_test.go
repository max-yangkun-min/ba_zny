package server

import (
	"bufio"
	"context"
	"database/sql"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/sandboxports"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	_ "modernc.org/sqlite"
)

// portProxyResolver stands in for the local authentication chain so these tests
// pin the proxy's behaviour rather than the chain's.
type portProxyResolver struct {
	// byToken decides the outcome for the credential the chain selects.
	byToken map[string]portProxyIdentity
}

type portProxyIdentity struct {
	userID string
	err    error
}

func (p *portProxyResolver) ResolveUserID(ctx context.Context, r *http.Request, q bool) (string, error) {
	id, _, err := p.ResolveCredential(ctx, r, q)
	return id, err
}

func (p *portProxyResolver) ResolveCredential(
	_ context.Context, r *http.Request, _ bool,
) (string, auth.Credential, error) {
	credential := auth.SelectCredential(r, "blade_token", false)
	identity, known := p.byToken[credential.Token]
	if !known {
		return "", credential, &auth.UpstreamError{Status: http.StatusUnauthorized, Detail: "Unauthorized"}
	}
	if identity.err != nil {
		return "", credential, identity.err
	}
	return identity.userID, credential, nil
}

type portProxyFixture struct {
	proxy    *SandboxPortProxy
	upstream *httptest.Server
	// seen captures what the sandbox port received on the last request.
	seen chan *http.Request
}

func newPortProxyFixture(t *testing.T, upstream http.HandlerFunc) *portProxyFixture {
	t.Helper()
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	database.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = database.Close() })
	for _, statement := range []string{
		`CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, intent TEXT, status TEXT,
			created_at TEXT, updated_at TEXT, shared INTEGER)`,
		`CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT)`,
		`CREATE TABLE session_runtime (session_id TEXT PRIMARY KEY, runtime_type TEXT, daemon_id TEXT,
			agent_runtime_id TEXT, provider_thread_id TEXT, blade_home TEXT, bound_at TEXT,
			runtime_generation INTEGER, runtime_state TEXT)`,
		`CREATE TABLE sandbox_port_pool (host_id TEXT, host_port INTEGER, user_id TEXT,
			allocated_at REAL, released_at REAL, PRIMARY KEY(host_id, host_port))`,
		`INSERT INTO sessions(id,user_id,intent,shared) VALUES('owned','user-1','预览应用',0)`,
		`INSERT INTO sessions(id,user_id,intent,shared) VALUES('desktop','user-1','桌面会话',0)`,
		`INSERT INTO sessions(id,user_id,intent,shared) VALUES('closing','user-1','正在关闭的桌面会话',0)`,
		`INSERT INTO users(id,username,display_name) VALUES('user-1','alice','爱丽丝')`,
		`INSERT INTO session_runtime(session_id,runtime_type,bound_at) VALUES('desktop','daemon','2026-01-01T00:00:00Z')`,
		`INSERT INTO session_runtime(session_id,runtime_type,bound_at,runtime_state)
			VALUES('closing','daemon','2026-01-01T00:00:00Z','closing')`,
		`INSERT INTO sandbox_port_pool(host_id,host_port,user_id) VALUES('test-host',30001,'user-1')`,
	} {
		if _, err := database.Exec(statement); err != nil {
			t.Fatalf("%s: %v", statement, err)
		}
	}

	seen := make(chan *http.Request, 8)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		clone := r.Clone(context.Background())
		if r.Body != nil {
			body, _ := io.ReadAll(r.Body)
			clone.Body = io.NopCloser(strings.NewReader(string(body)))
			r.Body = io.NopCloser(strings.NewReader(string(body)))
		}
		select {
		case seen <- clone:
		default:
		}
		upstream(w, r)
	}))
	t.Cleanup(server.Close)
	upstreamURL, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	port, err := portOfURL(upstreamURL)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := database.Exec(
		`UPDATE sandbox_port_pool SET host_port=? WHERE host_id='test-host'`, port); err != nil {
		t.Fatal(err)
	}

	bridge := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("the Python bridge was consulted")
	}))
	t.Cleanup(bridge.Close)
	client, err := auth.NewClient(bridge.URL, bridge.Client(), 0)
	if err != nil {
		t.Fatal(err)
	}
	client.UseIdentityResolver(&portProxyResolver{byToken: map[string]portProxyIdentity{
		"platform-pat":  {userID: "user-1"},
		"cookie-value":  {userID: "user-1"},
		"other-user":    {userID: "user-2"},
		"busy-upstream": {err: &auth.UpstreamError{Status: http.StatusServiceUnavailable, Detail: "auth busy"}},
	}})

	proxy := NewSandboxPortProxy(
		client, database, sessions.NewReader(database, sessions.SQLite),
		&sandboxports.Store{DB: database, HostID: "test-host"},
		bladeauth.Config{Cookie: bladeauth.CookieConfig{Name: "blade_token", RefreshName: "blade_refresh"}},
	)
	proxy.proxyHost = upstreamURL.Hostname()
	return &portProxyFixture{proxy: proxy, upstream: server, seen: seen}
}

func portOfURL(u *url.URL) (int, error) {
	port := u.Port()
	if port == "" {
		return 0, fmt.Errorf("upstream URL %q has no port", u)
	}
	var value int
	_, err := fmt.Sscanf(port, "%d", &value)
	return value, err
}

// request drives the proxy the way the router would: path values come from the
// route match, not from parsing the URL.
func (f *portProxyFixture) request(t *testing.T, method, path string, body io.Reader) *http.Request {
	t.Helper()
	upstreamURL, err := url.Parse(f.upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	port := upstreamURL.Port()
	target := "/proxy/owned/" + port
	if path != "" {
		target += "/" + strings.TrimPrefix(path, "/")
	}
	request := httptest.NewRequest(method, target, body)
	request.SetPathValue("session_id", "owned")
	request.SetPathValue("port", port)
	request.SetPathValue("path", path)
	request.Header.Set("Authorization", "Bearer platform-pat")
	return request
}

func (f *portProxyFixture) serve(request *http.Request) *httptest.ResponseRecorder {
	response := httptest.NewRecorder()
	f.proxy.Handler().ServeHTTP(response, request)
	return response
}

func (f *portProxyFixture) lastUpstream(t *testing.T) *http.Request {
	t.Helper()
	select {
	case request := <-f.seen:
		return request
	default:
		t.Fatal("the sandbox port was never reached")
		return nil
	}
}

func okHandler(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/plain")
	_, _ = w.Write([]byte("upstream"))
}

// The platform's own credentials must not reach the sandbox: it runs project
// code, and one leaked PAT is leaked for good.
func TestPortProxyStripsPlatformCredentials(t *testing.T) {
	fixture := newPortProxyFixture(t, okHandler)
	request := fixture.request(t, http.MethodGet, "index.html", nil)
	request.Header.Set("Cookie", "blade_token=cookie-value; app_session=keep-me; blade_refresh=r; blade_sdk_pat=p")
	request.URL.RawQuery = "token=platform-pat&mode=dev"

	if code := fixture.serve(request).Code; code != http.StatusOK {
		t.Fatalf("status = %d", code)
	}
	forwarded := fixture.lastUpstream(t)
	if forwarded.Header.Get("Authorization") != "" {
		t.Fatalf("the platform Bearer reached the sandbox: %q", forwarded.Header.Get("Authorization"))
	}
	if cookie := forwarded.Header.Get("Cookie"); cookie != "app_session=keep-me" {
		t.Fatalf("cookie forwarded as %q, want only the application's own", cookie)
	}
	if query := forwarded.URL.Query(); query.Get("token") != "" || query.Get("mode") != "dev" {
		t.Fatalf("query forwarded as %q, want the platform token removed", forwarded.URL.RawQuery)
	}
}

// A Bearer that is not the platform's belongs to the application: identity
// falls back to the cookie and the header is forwarded untouched.
func TestPortProxyForwardsApplicationBearerAfterCookieFallback(t *testing.T) {
	fixture := newPortProxyFixture(t, okHandler)
	request := fixture.request(t, http.MethodGet, "api/data", nil)
	request.Header.Set("Authorization", "Bearer application-own-token")
	request.Header.Set("Cookie", "blade_token=cookie-value")

	if code := fixture.serve(request).Code; code != http.StatusOK {
		t.Fatalf("status = %d", code)
	}
	forwarded := fixture.lastUpstream(t)
	if forwarded.Header.Get("Authorization") != "Bearer application-own-token" {
		t.Fatalf("application Bearer = %q, want it forwarded as sent", forwarded.Header.Get("Authorization"))
	}
}

// A credential in the platform namespace that fails verification is a
// rejection. Falling back to the cookie here would answer one user's explicit
// credential with another user's session.
func TestPortProxyDoesNotFallBackFromAFailedPlatformCredential(t *testing.T) {
	fixture := newPortProxyFixture(t, func(http.ResponseWriter, *http.Request) {
		t.Error("the sandbox was reached with a rejected credential")
	})
	request := fixture.request(t, http.MethodGet, "", nil)
	request.Header.Set("Authorization", "Bearer sk-blade-v3-revoked")
	request.Header.Set("Cookie", "blade_token=cookie-value")

	if code := fixture.serve(request).Code; code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", code)
	}
}

// A dependency failure keeps its own meaning. Retrying it as if the credential
// belonged to the application would hide an outage behind a 401.
func TestPortProxyPreservesNonAuthenticationFailures(t *testing.T) {
	fixture := newPortProxyFixture(t, okHandler)
	request := fixture.request(t, http.MethodGet, "", nil)
	request.Header.Set("Authorization", "Bearer busy-upstream")

	response := fixture.serve(request)
	if response.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want the upstream's 503", response.Code)
	}
}

func TestPortProxyOwnership(t *testing.T) {
	for name, tc := range map[string]struct {
		sessionID  string
		port       string
		token      string
		accept     string
		wantStatus int
		wantBody   string
	}{
		"unknown session": {"missing", "", "platform-pat", "", http.StatusNotFound, "Session not found"},
		"desktop session": {"desktop", "", "platform-pat", "", http.StatusNotFound, "该会话没有沙盒端口"},
		// A closing daemon session keeps its daemon identity. Reading it as a
		// sandbox would proxy a desktop session to an unrelated local container.
		"closing desktop session": {"closing", "", "platform-pat", "", http.StatusNotFound, "该会话没有沙盒端口"},
		"port out of range":       {"owned", "99999", "platform-pat", "", http.StatusNotFound, "端口不存在"},
		"another user":            {"owned", "", "other-user", "", http.StatusForbidden, "Access denied"},
		"port not in block":       {"owned", "30999", "platform-pat", "", http.StatusForbidden, "端口不属于当前会话用户的沙盒"},
		"denied page for a browser": {"owned", "", "other-user", "text/html",
			http.StatusForbidden, "该页面是爱丽丝的测试环境"},
	} {
		t.Run(name, func(t *testing.T) {
			fixture := newPortProxyFixture(t, func(http.ResponseWriter, *http.Request) {
				t.Error("an unauthorized request reached the sandbox")
			})
			request := fixture.request(t, http.MethodGet, "", nil)
			request.SetPathValue("session_id", tc.sessionID)
			if tc.port != "" {
				request.SetPathValue("port", tc.port)
			}
			request.Header.Set("Authorization", "Bearer "+tc.token)
			if tc.accept != "" {
				request.Header.Set("Accept", tc.accept)
			}
			response := fixture.serve(request)
			if response.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d (body %s)", response.Code, tc.wantStatus, response.Body.String())
			}
			if !strings.Contains(response.Body.String(), tc.wantBody) {
				t.Fatalf("body = %s, want it to mention %q", response.Body.String(), tc.wantBody)
			}
		})
	}
}

// A browser with no platform session gets a page it can act on; anything else
// keeps the machine-readable answer.
func TestPortProxyUnauthenticatedChallenge(t *testing.T) {
	for name, tc := range map[string]struct {
		accept   string
		wantHTML bool
	}{
		"browser":       {"text/html,application/xhtml+xml", true},
		"api client":    {"application/json", false},
		"no preference": {"", false},
	} {
		t.Run(name, func(t *testing.T) {
			fixture := newPortProxyFixture(t, func(http.ResponseWriter, *http.Request) {
				t.Error("an unauthenticated request reached the sandbox")
			})
			request := fixture.request(t, http.MethodGet, "app/page", nil)
			request.Header.Del("Authorization")
			if tc.accept != "" {
				request.Header.Set("Accept", tc.accept)
			}
			request.Host = "preview.example.com"
			response := fixture.serve(request)
			if response.Code != http.StatusUnauthorized {
				t.Fatalf("status = %d, want 401", response.Code)
			}
			body := response.Body.String()
			if tc.wantHTML {
				if !strings.Contains(body, "需要授权") || !strings.Contains(body, "/api/auth/login") {
					t.Fatalf("body = %s, want the authorize page", body)
				}
				// The login link must return the viewer to the address they
				// typed, not to the internal /proxy/ path nginx rewrote it to.
				if !strings.Contains(body, url.QueryEscape("http://preview.example.com/app/page")) {
					t.Fatalf("body = %s, want next= to point at the external URL", body)
				}
			} else if strings.Contains(body, "<html") {
				t.Fatalf("body = %s, want a JSON answer for a non-browser", body)
			}
		})
	}
}

// Header rules on the way out and back: the platform speaks for this origin, so
// the application's Date and Server never surface, and the platform's own
// cookie family can never be set by the application.
func TestPortProxyResponseHeaderRules(t *testing.T) {
	fixture := newPortProxyFixture(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Server", "werkzeug/3.0")
		w.Header().Set("Date", "Mon, 01 Jan 2020 00:00:00 GMT")
		w.Header().Add("Set-Cookie", "app_session=abc; Path=/")
		w.Header().Add("Set-Cookie", "blade_token=stolen; Path=/")
		w.Header().Add("Set-Cookie", "wide=1; Domain=example.com; Path=/")
		w.Header().Set("X-App", "kept")
		_, _ = w.Write([]byte("body"))
	})
	request := fixture.request(t, http.MethodPost, "submit", strings.NewReader("payload"))
	response := fixture.serve(request)

	if response.Header().Get("Server") != "" || response.Header().Get("Date") != "" {
		t.Fatalf("headers = %v, want Date and Server removed", response.Header())
	}
	if response.Header().Get("X-App") != "kept" {
		t.Fatal("an application header was dropped")
	}
	cookies := response.Header().Values("Set-Cookie")
	if len(cookies) != 1 || !strings.HasPrefix(cookies[0], "app_session=abc") {
		t.Fatalf("Set-Cookie = %v, want only the application's own host cookie", cookies)
	}

	forwarded := fixture.lastUpstream(t)
	if forwarded.Header.Get("X-Forwarded-Host") == "" || forwarded.Header.Get("X-Forwarded-Proto") != "http" {
		t.Fatalf("forwarded headers = %v", forwarded.Header)
	}
	if forwarded.Header.Get("X-Forwarded-For") != "" {
		t.Fatal("Python does not add X-Forwarded-For; adding one changes what the application sees")
	}
}

// The preview notice is the one place the body is rewritten.
func TestPortProxyPreviewTip(t *testing.T) {
	t.Run("injected before the closing body tag", func(t *testing.T) {
		fixture := newPortProxyFixture(t, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/html")
			w.Header().Set("ETag", `"v1"`)
			w.Header().Set("Last-Modified", "Mon, 01 Jan 2020 00:00:00 GMT")
			_, _ = w.Write([]byte("<!doctype html><html><body><p>app</p></body></html>"))
		})
		response := fixture.serve(fixture.request(t, http.MethodGet, "", nil))
		body := response.Body.String()
		if !strings.Contains(body, `data-blade-preview-tip="1"`) {
			t.Fatalf("body = %s, want the notice injected", body)
		}
		if strings.Index(body, `data-blade-preview-tip="1"`) > strings.Index(body, "</body>") {
			t.Fatal("the notice must come before </body>")
		}
		if response.Header().Get("ETag") != "" || response.Header().Get("Last-Modified") != "" {
			t.Fatal("a rewritten body must not keep the upstream validators")
		}
		if response.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("Cache-Control = %q, want no-store", response.Header().Get("Cache-Control"))
		}

		// The notice can only be injected into a body we receive in full.
		forwarded := fixture.lastUpstream(t)
		if forwarded.Header.Get("Accept-Encoding") != "identity" ||
			forwarded.Header.Get("If-None-Match") != "" || forwarded.Header.Get("If-Modified-Since") != "" {
			t.Fatalf("request headers = %v, want the conditional and compressed answers refused", forwarded.Header)
		}
	})

	t.Run("idempotent", func(t *testing.T) {
		fixture := newPortProxyFixture(t, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte(`<html><body><script data-blade-preview-tip="1"></script></body></html>`))
		})
		body := fixture.serve(fixture.request(t, http.MethodGet, "", nil)).Body.String()
		if strings.Count(body, `data-blade-preview-tip="1"`) != 1 {
			t.Fatalf("body = %s, want the existing notice left alone", body)
		}
	})

	t.Run("not applied to other content", func(t *testing.T) {
		fixture := newPortProxyFixture(t, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		})
		response := fixture.serve(fixture.request(t, http.MethodGet, "api", nil))
		if response.Body.String() != `{"ok":true}` {
			t.Fatalf("body = %s, want it untouched", response.Body.String())
		}
	})

	t.Run("not applied to a failed page", func(t *testing.T) {
		fixture := newPortProxyFixture(t, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/html")
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte("<html><body>missing</body></html>"))
		})
		response := fixture.serve(fixture.request(t, http.MethodGet, "", nil))
		if strings.Contains(response.Body.String(), "data-blade-preview-tip") {
			t.Fatal("the notice belongs on a served page, not on an error")
		}
	})

	t.Run("not applied to a write", func(t *testing.T) {
		fixture := newPortProxyFixture(t, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte("<html><body>posted</body></html>"))
		})
		response := fixture.serve(fixture.request(t, http.MethodPost, "", strings.NewReader("x")))
		if strings.Contains(response.Body.String(), "data-blade-preview-tip") {
			t.Fatal("a POST answer is not a page the viewer navigated to")
		}
	})
}

// The platform must not follow a redirect on the user's behalf: the second
// request would carry the platform's own position, not the viewer's.
func TestPortProxyDoesNotFollowRedirects(t *testing.T) {
	fixture := newPortProxyFixture(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Location", "/elsewhere")
		w.WriteHeader(http.StatusFound)
	})
	response := fixture.serve(fixture.request(t, http.MethodGet, "", nil))
	if response.Code != http.StatusFound || response.Header().Get("Location") != "/elsewhere" {
		t.Fatalf("status = %d location = %q, want the redirect passed through",
			response.Code, response.Header().Get("Location"))
	}
}

// A sandbox whose service is not running is a common, expected state — the
// viewer sees a page explaining it, not a bare gateway error.
func TestPortProxyUnreachableUpstream(t *testing.T) {
	for name, tc := range map[string]struct {
		accept   string
		wantHTML bool
	}{
		"browser":    {"text/html", true},
		"api client": {"application/json", false},
	} {
		t.Run(name, func(t *testing.T) {
			fixture := newPortProxyFixture(t, okHandler)
			fixture.upstream.Close()
			request := fixture.request(t, http.MethodGet, "", nil)
			request.Header.Set("Accept", tc.accept)
			response := fixture.serve(request)
			if response.Code != http.StatusBadGateway {
				t.Fatalf("status = %d, want 502", response.Code)
			}
			if strings.Contains(response.Body.String(), "<html") != tc.wantHTML {
				t.Fatalf("body = %s", response.Body.String())
			}
			if !strings.Contains(response.Body.String(), "可能是服务未启动或异常退出") {
				t.Fatalf("body = %s, want the explanation Python gives", response.Body.String())
			}
		})
	}
}

// A request body is handed to the sandbox as it arrives.
func TestPortProxyForwardsRequestBody(t *testing.T) {
	received := make(chan string, 1)
	fixture := newPortProxyFixture(t, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		received <- string(body)
		w.WriteHeader(http.StatusNoContent)
	})
	response := fixture.serve(fixture.request(t, http.MethodPut, "upload", strings.NewReader("payload-bytes")))
	if response.Code != http.StatusNoContent {
		t.Fatalf("status = %d", response.Code)
	}
	if body := <-received; body != "payload-bytes" {
		t.Fatalf("upstream body = %q", body)
	}
}

// hijackingEcho is a sandbox service that speaks a raw upgraded protocol: the
// handshake is HTTP, everything after it is bytes. A WebSocket looks exactly
// like this to a proxy, which is why the test does not need a WebSocket
// library to prove the pump works.
func hijackingEcho(t *testing.T) http.HandlerFunc {
	t.Helper()
	return func(w http.ResponseWriter, r *http.Request) {
		if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			http.Error(w, "expected an upgrade", http.StatusBadRequest)
			return
		}
		hijacker, ok := w.(http.Hijacker)
		if !ok {
			t.Error("the test upstream cannot hijack")
			return
		}
		connection, buffered, err := hijacker.Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		defer connection.Close()
		_, _ = buffered.WriteString("HTTP/1.1 101 Switching Protocols\r\n" +
			"Upgrade: websocket\r\nConnection: Upgrade\r\n" +
			"X-Upstream-Saw-Auth: " + r.Header.Get("Authorization") + "\r\n" +
			"X-Upstream-Saw-Cookie: " + r.Header.Get("Cookie") + "\r\n\r\n")
		_ = buffered.Flush()
		for {
			line, err := buffered.ReadString('\n')
			if err != nil {
				return
			}
			if _, err := buffered.WriteString("echo:" + line); err != nil {
				return
			}
			if err := buffered.Flush(); err != nil {
				return
			}
		}
	}
}

// routed serves the proxy the way the router does, so a test can reach it over
// a real connection instead of a recorder.
func (f *portProxyFixture) routed(t *testing.T) *httptest.Server {
	t.Helper()
	upstreamURL, err := url.Parse(f.upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	handler := f.proxy.Handler()
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		parts := strings.SplitN(strings.TrimPrefix(r.URL.Path, "/proxy/"), "/", 3)
		r.SetPathValue("session_id", parts[0])
		r.SetPathValue("port", upstreamURL.Port())
		if len(parts) > 2 {
			r.SetPathValue("path", parts[2])
		}
		handler.ServeHTTP(w, r)
	}))
	t.Cleanup(gateway.Close)
	return gateway
}

// An upgraded connection is forwarded and pumped in both directions, and the
// platform's credentials are stripped from the handshake just as they are from
// an ordinary request.
func TestPortProxyWebSocketUpgrade(t *testing.T) {
	fixture := newPortProxyFixture(t, hijackingEcho(t))
	gateway := fixture.routed(t)

	connection, err := net.Dial("tcp", strings.TrimPrefix(gateway.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	_, _ = fmt.Fprintf(connection, "GET /proxy/owned/0/socket HTTP/1.1\r\nHost: preview.example.com\r\n"+
		"Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n"+
		"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"+
		"Authorization: Bearer platform-pat\r\nCookie: blade_token=cookie-value; app=keep\r\n\r\n")

	reader := bufio.NewReader(connection)
	status, err := reader.ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(status, "101") {
		t.Fatalf("handshake = %q, want 101", status)
	}
	var sawAuth, sawCookie string
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		if strings.TrimSpace(line) == "" {
			break
		}
		if name, value, found := strings.Cut(line, ":"); found {
			switch strings.ToLower(strings.TrimSpace(name)) {
			case "x-upstream-saw-auth":
				sawAuth = strings.TrimSpace(value)
			case "x-upstream-saw-cookie":
				sawCookie = strings.TrimSpace(value)
			}
		}
	}
	if sawAuth != "" {
		t.Fatalf("the sandbox saw the platform Bearer on the handshake: %q", sawAuth)
	}
	if sawCookie != "app=keep" {
		t.Fatalf("handshake cookie = %q, want only the application's own", sawCookie)
	}

	if _, err := connection.Write([]byte("ping\n")); err != nil {
		t.Fatal(err)
	}
	echoed, err := reader.ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	if echoed != "echo:ping\n" {
		t.Fatalf("echo = %q, want the bytes pumped both ways", echoed)
	}
}

// An upgrade the caller may not make is refused before any connection to the
// sandbox exists. The viewer sees an ordinary HTTP refusal because the upgrade
// never happened.
func TestPortProxyWebSocketRefusedBeforeUpgrade(t *testing.T) {
	fixture := newPortProxyFixture(t, func(http.ResponseWriter, *http.Request) {
		t.Error("an unauthorized upgrade reached the sandbox")
	})
	gateway := fixture.routed(t)

	request, err := http.NewRequest(http.MethodGet, gateway.URL+"/proxy/owned/0/socket", nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Upgrade", "websocket")
	request.Header.Set("Connection", "Upgrade")
	request.Header.Set("Authorization", "Bearer other-user")
	response, err := gateway.Client().Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusForbidden {
		t.Fatalf("status = %d, want 403 without an upgrade", response.StatusCode)
	}
	if strings.EqualFold(response.Header.Get("Upgrade"), "websocket") {
		t.Fatal("the connection was upgraded despite the refusal")
	}
}

// Cases the Python baseline (tests/test_session_port_proxy.py) pins explicitly.
func TestPortProxyCredentialSelectionMatchesTheBaseline(t *testing.T) {
	t.Run("a URL token is not a credential here", func(t *testing.T) {
		fixture := newPortProxyFixture(t, func(http.ResponseWriter, *http.Request) {
			t.Error("a query token authenticated a preview request")
		})
		request := fixture.request(t, http.MethodGet, "", nil)
		request.Header.Del("Authorization")
		request.URL.RawQuery = "token=platform-pat"
		if code := fixture.serve(request).Code; code != http.StatusUnauthorized {
			t.Fatalf("status = %d, want 401: this route never reads a URL token", code)
		}
	})

	t.Run("a non-Bearer Authorization belongs to the application", func(t *testing.T) {
		fixture := newPortProxyFixture(t, okHandler)
		request := fixture.request(t, http.MethodGet, "", nil)
		request.Header.Set("Authorization", "Basic dXNlcjpwYXNz")
		request.Header.Set("Cookie", "blade_token=cookie-value")
		if code := fixture.serve(request).Code; code != http.StatusOK {
			t.Fatalf("status = %d", code)
		}
		if got := fixture.lastUpstream(t).Header.Get("Authorization"); got != "Basic dXNlcjpwYXNz" {
			t.Fatalf("Authorization = %q, want the application's own scheme forwarded", got)
		}
	})

	t.Run("extra whitespace still identifies a platform Bearer", func(t *testing.T) {
		fixture := newPortProxyFixture(t, okHandler)
		request := fixture.request(t, http.MethodGet, "", nil)
		request.Header.Set("Authorization", "Bearer    platform-pat")
		if code := fixture.serve(request).Code; code != http.StatusOK {
			t.Fatalf("status = %d", code)
		}
		if got := fixture.lastUpstream(t).Header.Get("Authorization"); got != "" {
			t.Fatalf("Authorization = %q, want the platform credential stripped", got)
		}
	})
}

// The address the viewer typed carries a port when the deployment listens on
// one. Losing it sends the user back to the wrong origin after logging in.
func TestExternalURLKeepsTheHostPort(t *testing.T) {
	request := httptest.NewRequest(http.MethodGet, "/proxy/owned/30001/dash?token=secret&tab=logs", nil)
	request.Host = "my-app-k3m9x2ab.app.localhost:81"
	got := externalURL(request, "dash")
	if got != "http://my-app-k3m9x2ab.app.localhost:81/dash?tab=logs" {
		t.Fatalf("external URL = %q", got)
	}
}

// Only the platform's token leaves the query string. Everything else keeps its
// position and its spelling: an application that signs its query would reject a
// re-encoded one, and a reordered query is a different cache key.
func TestWithoutAuthQueryTouchesOnlyTheToken(t *testing.T) {
	for name, tc := range map[string]struct{ raw, want string }{
		"no token":              {"b=2&a=1", "b=2&a=1"},
		"order preserved":       {"b=2&token=x&a=1", "b=2&a=1"},
		"escapes preserved":     {"q=a%20b&token=x", "q=a%20b"},
		"blank value preserved": {"flag&token=x", "flag"},
		"repeated token":        {"token=x&a=1&token=y", "a=1"},
		"encoded token name":    {"%74oken=x&a=1", "a=1"},
		"token-like name kept":  {"tokens=x&a=1", "tokens=x&a=1"},
		"empty":                 {"", ""},
	} {
		t.Run(name, func(t *testing.T) {
			if got := withoutAuthQuery(tc.raw); got != tc.want {
				t.Fatalf("withoutAuthQuery(%q) = %q, want %q", tc.raw, got, tc.want)
			}
		})
	}
}

// A page in a legacy Chinese encoding is not rewritten. The notice is UTF-8 and
// the rewritten response declares charset=utf-8, so injecting here would turn
// the whole document into mojibake instead of adding a banner. Python reaches
// the same answer by failing to decode the sample.
func TestPortProxyLeavesNonUTF8PagesAlone(t *testing.T) {
	// "<html><body>中文" with the Chinese bytes in GBK.
	page := append([]byte("<html><body>"), 0xd6, 0xd0, 0xce, 0xc4)
	page = append(page, []byte("</body></html>")...)
	fixture := newPortProxyFixture(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=gbk")
		_, _ = w.Write(page)
	})
	response := fixture.serve(fixture.request(t, http.MethodGet, "", nil))
	if strings.Contains(response.Body.String(), "data-blade-preview-tip") {
		t.Fatal("a non-UTF-8 page must not be rewritten")
	}
	if response.Body.String() != string(page) {
		t.Fatalf("body was altered: %q", response.Body.String())
	}
	if got := response.Header().Get("Content-Type"); got != "text/html; charset=gbk" {
		t.Fatalf("Content-Type = %q, want the upstream's own", got)
	}
}

// The cut-over itself: the Go router owns these paths, and nginx dispatches
// them through the template's hand-written prefix rather than a generated
// location. Both halves have to hold — owning the path without the nginx line
// changes nothing in production, and generating a location here would emit one
// that can never win against the template's `^~` prefix.
func TestSandboxPortProxyRoutesAreOwnedButNotGenerated(t *testing.T) {
	for _, target := range []string{
		"/proxy/session-1/3000",
		"/proxy/session-1/3000/",
		"/proxy/session-1/3000/index.html",
		"/proxy/session-1/3000/assets/app.js",
	} {
		request := httptest.NewRequest(http.MethodGet, target, nil)
		if !ownsRoute(request) {
			t.Fatalf("%s is not owned by the Go router; the development fallback would still hand it to Python", target)
		}
	}
	// A published application is a different route family and stays on Python.
	if ownsRoute(httptest.NewRequest(http.MethodGet, "/app-proxy/my-app-k3m9/index.html", nil)) {
		t.Fatal("/app-proxy/ must stay with Python until the publish chain migrates")
	}

	for _, candidate := range routes {
		if candidate.path != sandboxPortProxyPath && candidate.path != sandboxPortProxyDeepPath {
			continue
		}
		if !candidate.templateOwned {
			t.Fatalf("%s must be excluded from nginx generation", candidate.path)
		}
	}
}

// Every method an application can receive reaches Go. A method that fell
// through to Python would hit a route that no longer exists.
func TestSandboxPortProxyOwnsEveryProxiedMethod(t *testing.T) {
	for _, method := range sandboxPortProxyMethods {
		request := httptest.NewRequest(method, "/proxy/session-1/3000/api/items", nil)
		if !ownsRoute(request) {
			t.Fatalf("%s is not routed to Go", method)
		}
	}
}
