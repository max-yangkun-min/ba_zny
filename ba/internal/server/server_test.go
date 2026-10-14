package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
	"github.com/blade-hq/blade-agent/ba/internal/visits"
	_ "modernc.org/sqlite"
)

func routeByName(t *testing.T, name string) route {
	t.Helper()
	for _, candidate := range routes {
		if candidate.name == name {
			return candidate
		}
	}
	t.Fatalf("route %q is not registered", name)
	return route{}
}

// Shared with the real nginx include/template checks in
// tests/test_cluster_nginx_config.py. Handlers are markers here: ACL and
// response contracts remain in their existing handler tests.
func TestDevelopmentRouteOwnershipMatrix(t *testing.T) {
	data, err := os.ReadFile("testdata/route_ownership.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name, Method, URI, Development string
		Upgrade                        bool
	}
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Route-Owner", "python")
		w.Header().Set("X-Forwarded-Upgrade", r.Header.Get("Upgrade"))
		w.WriteHeader(http.StatusNoContent)
	}))
	defer python.Close()
	proxy, _, err := fallbackTarget(python.URL, "18020")
	if err != nil {
		t.Fatal(err)
	}
	table := cloneRoutes(routes)
	for i := range table {
		table[i].handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("X-Forwarded-Upgrade", r.Header.Get("Upgrade"))
			w.Header().Set("X-Route-Owner", "go")
			w.WriteHeader(http.StatusNoContent)
		})
	}
	handler := routerWithRoutes(table, proxy)
	for _, test := range cases {
		t.Run(test.Name, func(t *testing.T) {
			request := httptest.NewRequest(test.Method, test.URI, nil)
			if test.Upgrade {
				request.Header.Set("Connection", "Upgrade")
				request.Header.Set("Upgrade", "websocket")
			}
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			got := response.Header().Get("X-Route-Owner")
			if response.Code == http.StatusNotFound && got == "" {
				got = "blocked"
			}
			if got != test.Development {
				t.Fatalf("%s %s: owner=%q status=%d want=%q", test.Method, test.URI, got, response.Code, test.Development)
			}
			if test.Upgrade && response.Header().Get("X-Forwarded-Upgrade") != "websocket" {
				t.Fatal("route lost WebSocket upgrade header")
			}
		})
	}
}

func TestCommittedNginxIncludesMatchRouteAuthority(t *testing.T) {
	for _, test := range []struct {
		file     string
		generate func() error
	}{
		{"blade-agent-go-routes.conf", generateNginxLocations},
		{"blade-agent-go-route-maps.conf", generateNginxMaps},
	} {
		t.Run(test.file, func(t *testing.T) {
			committed, err := os.ReadFile(filepath.Join("../../../docker/runtime", test.file))
			if err != nil {
				t.Fatal(err)
			}
			if generated := captureStdout(t, test.generate); generated != string(committed) {
				t.Fatalf("%s differs from Go route table; run make routes", test.file)
			}
		})
	}
}

func TestSessionRoutesMatchOnlySupportedMethodsAndSegments(t *testing.T) {
	if !ownsRoute(httptest.NewRequest(http.MethodGet, "/api/sessions", nil)) {
		t.Fatal("GET /api/sessions should be owned by Go")
	}
	for _, request := range []*http.Request{
		httptest.NewRequest(http.MethodPost, "/api/sessions", nil),
		httptest.NewRequest(http.MethodDelete, "/api/sessions/s1", nil),
		httptest.NewRequest(http.MethodGet, "/api/sessions/s1/not-a-registered-subroute", nil),
		httptest.NewRequest(http.MethodGet, "//api/sessions", nil),
	} {
		if ownsRoute(request) {
			t.Fatalf("unexpected Go-owned route: %s %s", request.Method, request.URL.Path)
		}
	}
	values, ok := routeMatch(sessionDetailPath, "/api/sessions/session-1")
	if !ok || values["session_id"] != "session-1" {
		t.Fatalf("detail match=%v values=%v", ok, values)
	}
	if _, ok := routeMatch(sessionDetailPath, "/api/sessions//"); ok {
		t.Fatal("an empty single-segment parameter must not match")
	}
	if values, ok := routeMatch("/{path...}", "/"); !ok || values["path"] != "" {
		t.Fatalf("root path converter match=%v values=%v", ok, values)
	}
}

func TestSessionRoutesOwnQueriesAndKeepSpecialPathsOnFallback(t *testing.T) {
	tests := []struct {
		name   string
		method string
		path   string
		want   bool
	}{
		{name: "list without query", method: http.MethodGet, path: "/api/sessions", want: true},
		{name: "list empty query", method: http.MethodGet, path: "/api/sessions?q=", want: true},
		{name: "list whitespace query", method: http.MethodGet, path: "/api/sessions?q=%20%20", want: true},
		{name: "list content search", method: http.MethodGet, path: "/api/sessions?q=budget", want: true},
		{name: "list repeated last empty", method: http.MethodGet, path: "/api/sessions?q=budget&q=", want: true},
		{name: "list repeated last search", method: http.MethodGet, path: "/api/sessions?q=&q=budget", want: true},
		{name: "list write", method: http.MethodPost, path: "/api/sessions", want: false},
		{name: "detail", method: http.MethodGet, path: "/api/sessions/session-1", want: true},
		{name: "detail delete", method: http.MethodDelete, path: "/api/sessions/session-1", want: false},
		{name: "console special route", method: http.MethodGet, path: "/api/sessions/console", want: true},
		{name: "session import special route", method: http.MethodGet, path: "/api/sessions/import", want: false},
		{name: "session import preview special route", method: http.MethodGet, path: "/api/sessions/preview-import", want: false},
		{name: "skill data special route", method: http.MethodGet, path: "/api/sessions/with-skill-data", want: false},
		// 定位请求也归 Go：带 from_entry_id 的切片与校验已搬进 Go handler，
		// 不再按查询串分流给 Python。
		{name: "turns default page", method: http.MethodGet, path: "/api/sessions/session-1/turns?limit=2", want: true},
		{name: "turns older page", method: http.MethodGet, path: "/api/sessions/session-1/turns?before=t2", want: true},
		{name: "turns locate", method: http.MethodGet, path: "/api/sessions/session-1/turns?from_entry_id=t2", want: true},
		{name: "turns locate without value", method: http.MethodGet, path: "/api/sessions/session-1/turns?from_entry_id", want: true},
		{name: "turns locate encoded name", method: http.MethodGet, path: "/api/sessions/session-1/turns?from%5Fentry_id=t2", want: true},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			request := httptest.NewRequest(test.method, test.path, nil)
			if got := ownsRoute(request); got != test.want {
				t.Fatalf("ownsRoute(%s %s)=%v want %v", test.method, test.path, got, test.want)
			}
		})
	}
}

func TestRouterOwnsTurnIndexAndCommands(t *testing.T) {
	for _, path := range []string{"/api/sessions/session-1/turn-index", "/api/sessions/session-1/turn-commands"} {
		if !ownsRouteIn(routes, httptest.NewRequest(http.MethodGet, path, nil)) {
			t.Fatalf("route must be Go-owned: %s", path)
		}
	}
}

func TestRouterServesTurnsLocateInGo(t *testing.T) {
	var forwarded []string
	python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded = append(forwarded, r.URL.RequestURI())
		w.WriteHeader(http.StatusTeapot)
	}))
	defer python.Close()
	proxy, _, err := fallbackTarget(python.URL, "18020")
	if err != nil {
		t.Fatal(err)
	}
	for _, uri := range []string{
		"/api/sessions/session-1/turns?from_entry_id=t2",
		"/api/sessions/session-1/turns?from%5Fentry_id=t2",
	} {
		request := httptest.NewRequest(http.MethodGet, uri, nil)
		if !ownsRouteIn(routes, request) {
			t.Fatalf("locate request %s must be owned by Go", uri)
		}
	}
	// 直接走 router（不走 nginx）时，定位请求不该落到 Python 回退上。
	rec := httptest.NewRecorder()
	router(proxy).ServeHTTP(
		rec,
		httptest.NewRequest(http.MethodGet, "/api/sessions/session-1/turns?from_entry_id=t2", nil),
	)
	if len(forwarded) != 0 {
		t.Fatalf("locate request was forwarded to Python: %v", forwarded)
	}
}

func TestRunRouteSnapshotDoesNotMutateGlobalDeclarations(t *testing.T) {
	originalLen := len(routes)
	active := cloneRoutes(routes)
	filtered := filterPublicSharingRoutes(active)
	if len(routes) != originalLen {
		t.Fatalf("global route table length changed: got %d want %d", len(routes), originalLen)
	}
	for i := range filtered {
		filtered[i].handler = http.HandlerFunc(func(http.ResponseWriter, *http.Request) {})
	}
	for _, candidate := range routes {
		if candidate.handler != nil {
			t.Fatalf("global route %q received a handler from local snapshot", candidate.path)
		}
	}
	// Deep-copying method/exclusion slices matters as much as copying the
	// outer structs: a later per-run filter or handler setup must not alter the
	// declarations used by another server instance.
	if len(active) > 0 {
		active[0].methods = append(active[0].methods, "PATCH")
		if len(routes[0].methods) == len(active[0].methods) {
			t.Fatal("route method slice was shared with global declarations")
		}
	}
}

func TestRouterKeepsSessionWritesOnFallback(t *testing.T) {
	var calls int
	python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if r.URL.Path != "/api/sessions" || (r.Method != http.MethodPost && r.Method != http.MethodGet) {
			t.Errorf("unexpected fallback request: %s %s", r.Method, r.URL.Path)
		}
		if r.Method == http.MethodPost {
			w.WriteHeader(http.StatusCreated)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer python.Close()
	proxy, _, err := fallbackTarget(python.URL, "18020")
	if err != nil {
		t.Fatal(err)
	}
	post := httptest.NewRecorder()
	router(proxy).ServeHTTP(post, httptest.NewRequest(http.MethodPost, "/api/sessions", nil))
	if post.Code != http.StatusCreated || calls != 1 {
		t.Fatalf("post status=%d calls=%d", post.Code, calls)
	}

}

func TestNginxLocationRendersSessionPatterns(t *testing.T) {
	list := routeByName(t, "sessions_list")
	got, err := nginxLocationForRoute(list)
	if err != nil || got != `location ~ ^/api/sessions/?$` {
		t.Fatalf("list location=%q err=%v", got, err)
	}
	detail := routeByName(t, "sessions_detail")
	got, err = nginxLocationForRoute(detail)
	want := `location ~ ^/api/sessions/(?!console/?$|import/?$|preview-import/?$|with-skill-data/?$)[^/]+/?$`
	if err != nil || got != want {
		t.Fatalf("detail location=%q err=%v want %q", got, err, want)
	}
	// The generic helper remains useful for unnamed routes and must not inherit
	// session-specific exclusions.
	got, err = nginxLocation(sessionDetailPath)
	if err != nil || got != `location ~ ^/api/sessions/[^/]+/?$` {
		t.Fatalf("generic location=%q err=%v", got, err)
	}
}

// 没有 Python 回落的生产入口（entrypoint 不带 --dev-fallback）也要认这条规则：
// 定位请求归 Go，所以它不该被当成别的路由而落成 JSON 404。
func TestRouterWithoutFallbackServesLocateRequests(t *testing.T) {
	request := httptest.NewRequest(
		http.MethodGet,
		"/api/sessions/session-1/turns?from_entry_id=t2",
		nil,
	)
	if !ownsRouteIn(routes, request) {
		t.Fatal("a locate request must be owned by Go")
	}
	if !ownsRouteIn(routes, httptest.NewRequest(http.MethodGet, "/api/sessions/session-1/turns?limit=2", nil)) {
		t.Fatal("a plain turns request must still be owned by Go")
	}
}

func TestGenerateNginxMapsUsesHttpContextAndMethodFallback(t *testing.T) {
	output := captureStdout(t, generateNginxMaps)
	for _, want := range []string{
		"map $request_method $ba_get {",
		"GET http://blade_agent_go;",
		"default " + nginxPythonFallbackVariable + ";",
	} {
		if !strings.Contains(output, want) {
			t.Fatalf("generated map missing %q: %s", want, output)
		}
	}
	if strings.Contains(output, " if (") || strings.Contains(output, "proxy_pass http://blade_agent_go") {
		t.Fatalf("map output contains server-context dispatch: %s", output)
	}
	// 兜底目标一旦退回成写死的 upstream 名，多 worker 部署下创建会话等请求会重新
	// 钉在主 worker 上，而配置本身仍然合法、nginx 也不报错（#2756）。
	if strings.Contains(output, "blade_agent_uvicorn") {
		t.Fatalf("map output pins a single worker upstream: %s", output)
	}
}

func TestGenerateNginxRoutesServesTurnsLocateThroughMethodMap(t *testing.T) {
	turns := routeByName(t, "sessions_turns")
	// 定位搬进 Go 后，这条路由不再需要按查询串分流的专用变量：
	// default 分支的用途就剩"方法不匹配时回落 Python"。
	upstream := nginxUpstreamVariable(turns)
	if upstream != "$ba_get" {
		t.Fatalf("turns upstream=%q want the shared method map", upstream)
	}
	location, err := nginxLocationForRoute(turns)
	if err != nil {
		t.Fatal(err)
	}
	locations := captureStdout(t, generateNginxLocations)
	if !strings.Contains(locations, location+" {\n    proxy_pass $ba_get;") {
		t.Fatalf("turns location does not proxy through $ba_get: %s", locations)
	}

	// 生成物里不应再出现任何 $args 分流的 map：唯一的使用者就是定位。
	maps := captureStdout(t, generateNginxMaps)
	if strings.Contains(maps, "$ba_sessions_turns") {
		t.Fatalf("generated maps still route turns by query string:\n%s", maps)
	}
}

func captureStdout(t *testing.T, fn func() error) string {
	t.Helper()
	old := os.Stdout
	reader, writer, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	os.Stdout = writer
	callErr := fn()
	_ = writer.Close()
	os.Stdout = old
	var output bytes.Buffer
	_, readErr := output.ReadFrom(reader)
	_ = reader.Close()
	if callErr != nil {
		t.Fatal(callErr)
	}
	if readErr != nil {
		t.Fatal(readErr)
	}
	return output.String()
}

func TestWorkspaceHandlersFailClosedWithoutAuthorizationDependencies(t *testing.T) {
	h := NewWorkspaceFileHandlers(WorkspaceFileOptions{Root: t.TempDir()})
	r := httptest.NewRequest(http.MethodGet, "/api/sessions/s1/ls", nil)
	w := httptest.NewRecorder()
	h.ListDirHandler().ServeHTTP(w, r)
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
	var payload map[string]string
	if err := json.Unmarshal(w.Body.Bytes(), &payload); err != nil || payload["detail"] == "" {
		t.Fatalf("want FastAPI detail error, body=%q err=%v", w.Body.String(), err)
	}
}

func TestWorkspaceHandlersCheckVersionAfterSessionAuthorization(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"user_id":"user-a"}`))
	}))
	defer upstream.Close()
	client, err := auth.NewClient(upstream.URL, upstream.Client(), time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	if _, err := database.Exec("CREATE TABLE sessions(id TEXT PRIMARY KEY, user_id TEXT, shared BOOLEAN); INSERT INTO sessions VALUES ('s1', 'user-a', 0)"); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	workspaceRoot := filepath.Join(root, "s1", "workspace")
	if err := os.MkdirAll(workspaceRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	secret := filepath.Join(workspaceRoot, "secret.txt")
	if err := os.WriteFile(secret, []byte("must remain untouched"), 0o600); err != nil {
		t.Fatal(err)
	}
	var checked []string
	options := WorkspaceFileOptions{
		Root:     root,
		Auth:     client,
		Database: database,
		CheckWorkspaceVersion: func(_ context.Context, sessionID string) error {
			checked = append(checked, sessionID)
			return sessions.ErrWorkspaceVersionTooNew
		},
	}

	readResponse := httptest.NewRecorder()
	readRequest := httptest.NewRequest(http.MethodGet, "/api/sessions/s1/files/secret.txt?session_id=s1", nil)
	readRequest.Header.Set("Authorization", "Bearer test")
	NewWorkspaceFileHandlers(options).ReadFileHandler().ServeHTTP(readResponse, readRequest)
	if readResponse.Code != http.StatusConflict || strings.Contains(readResponse.Body.String(), "must remain untouched") {
		t.Fatalf("version guard did not block read: status=%d body=%q", readResponse.Code, readResponse.Body.String())
	}

	writeResponse := httptest.NewRecorder()
	writeRequest := httptest.NewRequest(http.MethodDelete, "/api/sessions/s1/files/secret.txt?session_id=s1", nil)
	writeRequest.Header.Set("Authorization", "Bearer test")
	NewWorkspaceWriteHandlers(options).DeleteHandler().ServeHTTP(writeResponse, writeRequest)
	if writeResponse.Code != http.StatusConflict {
		t.Fatalf("version guard did not block write: status=%d body=%q", writeResponse.Code, writeResponse.Body.String())
	}
	if _, err := os.Stat(secret); err != nil {
		t.Fatalf("guarded write touched the file: %v", err)
	}
	if strings.Join(checked, ",") != "s1,s1" {
		t.Fatalf("version checks=%v, want one authenticated check per handler", checked)
	}
}

func TestRouterReturnsJSON404(t *testing.T) {
	r := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/anything", nil)
	router(nil).ServeHTTP(r, req)
	if r.Code != 404 || !strings.Contains(r.Header().Get("Content-Type"), "application/json") || !strings.Contains(r.Body.String(), "route not found") {
		t.Fatalf("unexpected response: %d %s %q", r.Code, r.Header().Get("Content-Type"), r.Body.String())
	}
}

func TestRouterNeverFallsBackToInternalAuthRoutes(t *testing.T) {
	var calls atomic.Int32
	python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusTeapot)
	}))
	defer python.Close()
	proxy, _, err := fallbackTarget(python.URL, "18020")
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/api/internal/whoami", "/api/internal", "/api/internal/"} {
		response := httptest.NewRecorder()
		router(proxy).ServeHTTP(response, httptest.NewRequest(http.MethodGet, path, nil))
		if response.Code != http.StatusNotFound {
			t.Fatalf("path=%q status=%d body=%s", path, response.Code, response.Body.String())
		}
	}
	if got := calls.Load(); got != 0 {
		t.Fatalf("internal route reached fallback %d times", got)
	}
}

func TestRouterBlocksDisabledPublicSharingBeforeFallback(t *testing.T) {
	var calls atomic.Int32
	python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer python.Close()
	proxy, _, err := fallbackTarget(python.URL, "18020")
	if err != nil {
		t.Fatal(err)
	}
	// This is the same snapshot Run builds when BLADE_PUBLIC_SHARING is off.
	h := routerWithRoutesPolicy(filterPublicSharingRoutes(cloneRoutes(routes)), proxy, true)
	for _, tc := range []struct {
		method, path string
	}{
		{http.MethodPost, "/api/sessions/s1/share"},
		{http.MethodPost, "/api/sessions/s1/share/"},
		{http.MethodDelete, "/api/sessions/s1/share/token"},
		{http.MethodGet, "/api/share/token"},
		{http.MethodGet, "/api/share/token/"},
	} {
		response := httptest.NewRecorder()
		h.ServeHTTP(response, httptest.NewRequest(tc.method, tc.path, nil))
		if response.Code != http.StatusNotFound {
			t.Fatalf("%s %s status=%d body=%s", tc.method, tc.path, response.Code, response.Body.String())
		}
	}
	if got := calls.Load(); got != 0 {
		t.Fatalf("disabled public-sharing routes reached fallback %d times", got)
	}
}

func TestRouterRedirectsGoRouteTrailingSlash(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/api/sessions/s1/extra_info/?x=1", nil)
	resp := httptest.NewRecorder()
	router(nil).ServeHTTP(resp, req)
	if resp.Code != http.StatusTemporaryRedirect {
		t.Fatalf("status=%d body=%s", resp.Code, resp.Body.String())
	}
	if got, want := resp.Header().Get("Location"), "/api/sessions/s1/extra_info?x=1"; got != want {
		t.Fatalf("location=%q want %q", got, want)
	}
}

func TestRouterDoesNotRedirectUnknownTrailingSlash(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/api/unknown/", nil)
	resp := httptest.NewRecorder()
	router(nil).ServeHTTP(resp, req)
	if resp.Code != http.StatusNotFound {
		t.Fatalf("status=%d body=%s", resp.Code, resp.Body.String())
	}
}

// The statistics endpoint is anonymous by design, so it has to answer before
// owner routing, admission budgets and the Python fallback. This test wires no
// auth client at all: a request that entered the authentication chain would
// fail loudly instead of silently counting a page view.
func TestRouterServesSiteVisitsBeforeFallbackAndAuthentication(t *testing.T) {
	var calls atomic.Int32
	python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer python.Close()
	proxy, _, err := fallbackTarget(python.URL, "18020")
	if err != nil {
		t.Fatal(err)
	}
	service, err := visits.Open(visits.Options{Workspace: t.TempDir(), Logger: log.New(io.Discard, "", 0)})
	if err != nil {
		t.Fatal(err)
	}
	defer service.Close()
	// This is the same composition Run builds around the business gateway.
	h := gatewayCORS(visits.Gateway(service, routerWithRoutes(cloneRoutes(routes), proxy)))

	for _, tc := range []struct {
		method, path string
		want         int
	}{
		{http.MethodPost, "/api/site-visits", http.StatusAccepted},
		{http.MethodPost, "/api/site-visits/", http.StatusAccepted},
		// No login cookie, and an unrelated one the endpoint must ignore.
		{http.MethodGet, "/api/site-visits", http.StatusOK},
		{http.MethodPut, "/api/site-visits", http.StatusMethodNotAllowed},
		{http.MethodOptions, "/api/site-visits", http.StatusMethodNotAllowed},
	} {
		request := httptest.NewRequest(tc.method, tc.path, nil)
		request.Header.Set("Cookie", "session=expired-unrelated-value")
		response := httptest.NewRecorder()
		h.ServeHTTP(response, request)
		if response.Code != tc.want {
			t.Fatalf("%s %s status=%d body=%s", tc.method, tc.path, response.Code, response.Body.String())
		}
	}
	if got := calls.Load(); got != 0 {
		t.Fatalf("the statistics endpoint reached the Python fallback %d times", got)
	}

	// The fallback still answers what it owns, so the assertions above prove the
	// dispatch order rather than a server that never proxies anything.
	response := httptest.NewRecorder()
	h.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/unmigrated-route", nil))
	if response.Code != http.StatusOK || calls.Load() != 1 {
		t.Fatalf("status=%d calls=%d, want the fallback to serve an unmigrated path", response.Code, calls.Load())
	}
}

func TestFallbackTargetUsesFallbackForAuthDelegation(t *testing.T) {
	proxy, authURL, err := fallbackTarget("https://python.example:18443/dev/?token=ignored#fragment", "18020")
	if err != nil || proxy == nil {
		t.Fatalf("proxy=%v err=%v", proxy, err)
	}
	if authURL != "https://python.example:18443" {
		t.Fatalf("auth URL=%q", authURL)
	}
}

func TestFallbackTargetDefaultsToInternalPort(t *testing.T) {
	proxy, authURL, err := fallbackTarget("", "19123")
	if err != nil || proxy != nil || authURL != "http://127.0.0.1:19123" {
		t.Fatalf("proxy=%v authURL=%q err=%v", proxy, authURL, err)
	}
}

func TestWorkspaceRouteValuesDecodeWildcardWithoutReinterpretingSession(t *testing.T) {
	for _, tc := range []struct {
		path, wantSession, wantTail string
	}{
		{path: "/api/sessions/s1/files/docs%2Fnote.txt", wantSession: "s1", wantTail: "docs/note.txt"},
		{path: "/api/sessions/s1/serve/index.html", wantSession: "s1", wantTail: "index.html"},
		{path: "/api/sessions/s1/download-dir/docs%2F", wantSession: "s1", wantTail: "docs/"},
	} {
		t.Run(tc.path, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, tc.path, nil)
			session, tail := routeValues(r, "file_path")
			if strings.Contains(tc.path, "/download-dir/") {
				session, tail = routeValues(r, "workspace_path")
			}
			if session != tc.wantSession || tail != tc.wantTail {
				t.Fatalf("session=%q tail=%q, want %q %q", session, tail, tc.wantSession, tc.wantTail)
			}
		})
	}
	bad := httptest.NewRequest(http.MethodGet, "/api/sessions/s%2Fx/files/x", nil)
	if session, _ := routeValues(bad, "file_path"); session != "s/x" {
		t.Fatalf("route parser should leave invalid session for resolver, got %q", session)
	}
}

func TestWorkspaceRouteValuesPreserveAbsoluteWildcardFromServeMux(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/api/sessions/s1/ls/root/%E6%96%87%E6%A1%A3", nil)
	// This is the value net/http's wildcard matcher exposes after decoding an
	// encoded slash; SetPathValue avoids its canonical-path redirect while
	// testing the handler boundary directly.
	req.SetPathValue("session_id", "s1")
	req.SetPathValue("workspace_path", "/root/文档")
	session, tail := routeValues(req, "workspace_path")
	if session != "s1" || tail != "/root/文档" {
		t.Fatalf("session=%q tail=%q, want s1 and absolute /root path", session, tail)
	}
}

func TestWorkspaceRouteValuesRejectSessionQueryMismatch(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/api/sessions/victim/files/secret.txt?session_id=owned", nil)
	if session, path := routeValues(req, "file_path"); session != "" || path != "" {
		t.Fatalf("mismatched query session must not authorize URL target: session=%q path=%q", session, path)
	}
}

func TestEscapeFilenamePreservesSafeCharacters(t *testing.T) {
	got := escapeFilename("报告\\备份\".zip\r\n")
	if want := "报告\\备份\".zip__"; got != want {
		t.Fatalf("escapeFilename()=%q, want %q", got, want)
	}
}

func TestWorkspaceHandlersNeverReadLocalDiskForDaemonSession(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("{\"user_id\":\"user-a\"}"))
	}))
	defer upstream.Close()
	client, err := auth.NewClient(upstream.URL, upstream.Client(), time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	if _, err := database.Exec("CREATE TABLE sessions(id TEXT PRIMARY KEY, user_id TEXT, shared BOOLEAN); INSERT INTO sessions VALUES ('s1', 'user-a', 0)"); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "s1", "workspace"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "s1", "workspace", "secret.txt"), []byte("must not be read"), 0o600); err != nil {
		t.Fatal(err)
	}
	h := NewWorkspaceFileHandlers(WorkspaceFileOptions{
		Root: root, Auth: client, Database: database,
		DaemonSession: func(_ context.Context, sessionID, userID string) (DaemonFileDelegate, bool, error) {
			if sessionID != "s1" || userID != "user-a" {
				t.Fatalf("unexpected daemon lookup session=%q user=%q", sessionID, userID)
			}
			return nil, true, nil
		},
	})
	r := httptest.NewRequest(http.MethodGet, "/api/sessions/s1/files/secret.txt?session_id=s1", nil)
	w := httptest.NewRecorder()
	h.ReadFileHandler().ServeHTTP(w, r)
	if w.Code != http.StatusNotImplemented || strings.Contains(w.Body.String(), "must not be read") {
		t.Fatalf("daemon fallback leaked local file: status=%d body=%q", w.Code, w.Body.String())
	}
	var payload map[string]string
	if err := json.Unmarshal(w.Body.Bytes(), &payload); err != nil || payload["detail"] == "" {
		t.Fatalf("want detail JSON, body=%q err=%v", w.Body.String(), err)
	}
}

func TestWorkspaceHandlersUseLocalResolverWhenDaemonClassifierIsUnset(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"user_id":"user-a"}`))
	}))
	defer upstream.Close()
	client, err := auth.NewClient(upstream.URL, upstream.Client(), time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	if _, err := database.Exec("CREATE TABLE sessions(id TEXT PRIMARY KEY, user_id TEXT, shared BOOLEAN); INSERT INTO sessions VALUES ('s1', 'user-a', 0)"); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	workspaceRoot := filepath.Join(root, "s1", "workspace")
	if err := os.MkdirAll(workspaceRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspaceRoot, "local.txt"), []byte("local content"), 0o600); err != nil {
		t.Fatal(err)
	}
	h := NewWorkspaceFileHandlers(WorkspaceFileOptions{Root: root, Auth: client, Database: database})
	r := httptest.NewRequest(http.MethodGet, "/api/sessions/s1/files/local.txt?session_id=s1", nil)
	w := httptest.NewRecorder()
	h.ReadFileHandler().ServeHTTP(w, r)
	if w.Code != http.StatusOK || w.Body.String() != "local content" {
		t.Fatalf("local resolver should serve when daemon classifier is unset: status=%d body=%q", w.Code, w.Body.String())
	}
}

func TestResolveSessionWorkspacePathUsesExecutionSessionProjectDefaultOrder(t *testing.T) {
	db := sessionHandlerDB(t)
	root := t.TempDir()
	paths := []string{
		filepath.Join(root, "execution"),
		filepath.Join(root, "session"),
		filepath.Join(root, "project"),
	}
	for _, path := range paths {
		if err := os.MkdirAll(path, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Exec(`
		CREATE TABLE agent_board_project (id INTEGER PRIMARY KEY, workspace_path TEXT);
		CREATE TABLE agent_board_session (project_id INTEGER, session_id TEXT);
		CREATE TABLE agent_board_task (id INTEGER PRIMARY KEY, session_id TEXT, execution_json TEXT);
		CREATE TABLE agent_board_task_run (
			id INTEGER PRIMARY KEY, task_id INTEGER, generation INTEGER,
			session_id TEXT, execution_json TEXT
		);
		CREATE TABLE session_runtime (
			session_id TEXT PRIMARY KEY, runtime_type TEXT NOT NULL, daemon_id TEXT,
			agent_runtime_id TEXT, provider_thread_id TEXT, blade_home TEXT, bound_at TEXT NOT NULL
		);
		INSERT INTO agent_board_project VALUES (7, '/placeholder');
		INSERT INTO agent_board_session VALUES (7, 'owned');
	`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE sessions SET workspace_path = ? WHERE id = 'owned'`, paths[1]); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE agent_board_project SET workspace_path = ? WHERE id = 7`, paths[2]); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO agent_board_task VALUES (9, 'owned', ?)`, `{"workspace_path":"`+paths[0]+`"}`); err != nil {
		t.Fatal(err)
	}
	reader := sessions.NewReader(db, sessions.SQLite)
	got, err := resolveSessionWorkspacePath(context.Background(), root, reader, "owned")
	if err != nil || got != paths[0] {
		t.Fatalf("execution path=%q err=%v want %q", got, err, paths[0])
	}
	if _, err := db.Exec(`DELETE FROM agent_board_task`); err != nil {
		t.Fatal(err)
	}
	got, err = resolveSessionWorkspacePath(context.Background(), root, reader, "owned")
	if err != nil || got != paths[1] {
		t.Fatalf("session path=%q err=%v want %q", got, err, paths[1])
	}
	if _, err := db.Exec(`UPDATE sessions SET workspace_path = NULL WHERE id = 'owned'`); err != nil {
		t.Fatal(err)
	}
	got, err = resolveSessionWorkspacePath(context.Background(), root, reader, "owned")
	if err != nil || got != paths[2] {
		t.Fatalf("project path=%q err=%v want %q", got, err, paths[2])
	}
	if _, err := db.Exec(`DELETE FROM agent_board_session`); err != nil {
		t.Fatal(err)
	}
	defaultRoot := filepath.Join(root, "users", "u1", "智能助手工作空间", "owned")
	if err := os.MkdirAll(defaultRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	got, err = resolveSessionWorkspacePath(context.Background(), root, reader, "owned")
	if err != nil || got != defaultRoot {
		t.Fatalf("default path=%q err=%v", got, err)
	}
}

func TestGatewayCORSWrapsEarlyResponses(t *testing.T) {
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	})
	req := httptest.NewRequest(http.MethodGet, "/api/sessions/s1/files/a.txt", nil)
	req.Header.Set("Origin", "https://client.example")
	resp := httptest.NewRecorder()
	gatewayCORS(next).ServeHTTP(resp, req)
	if resp.Code != http.StatusServiceUnavailable || resp.Header().Get("Access-Control-Allow-Origin") != "https://client.example" {
		t.Fatalf("status=%d cors=%q", resp.Code, resp.Header().Get("Access-Control-Allow-Origin"))
	}
}

func TestResolveSessionWorkspacePathKeepsOwnerlessLegacyFallbackWithResolver(t *testing.T) {
	db := sessionHandlerDB(t)
	if _, err := db.Exec(`
		CREATE TABLE session_runtime (
			session_id TEXT PRIMARY KEY, runtime_type TEXT NOT NULL, daemon_id TEXT,
			agent_runtime_id TEXT, provider_thread_id TEXT, blade_home TEXT, bound_at TEXT NOT NULL
		);
		UPDATE sessions SET user_id = NULL, workspace_path = NULL WHERE id = 'owned';
	`); err != nil {
		t.Fatal(err)
	}
	reader := sessions.NewReader(db, sessions.SQLite)
	root := t.TempDir()
	resolver := func(context.Context, string) (string, error) {
		t.Fatal("ownerless session must not invoke the owner resolver")
		return "", nil
	}
	got, err := resolveSessionWorkspacePathWithResolver(
		context.Background(), root, reader, "owned", resolver, true,
	)
	want := filepath.Join(root, "owned", "workspace")
	if err != nil || got != want {
		t.Fatalf("ownerless path=%q err=%v want %q", got, err, want)
	}
}

func TestResolveSessionWorkspacePathFailsClosedForDaemon(t *testing.T) {
	db := sessionHandlerDB(t)
	if _, err := db.Exec(`
		CREATE TABLE session_runtime (
			session_id TEXT PRIMARY KEY, runtime_type TEXT NOT NULL, daemon_id TEXT,
			agent_runtime_id TEXT, provider_thread_id TEXT, blade_home TEXT, bound_at TEXT NOT NULL
		);
		INSERT INTO session_runtime (session_id, runtime_type, daemon_id, bound_at)
		VALUES ('owned', 'native', 'daemon-1', '2026-01-01T00:00:00Z');
	`); err != nil {
		t.Fatal(err)
	}
	reader := sessions.NewReader(db, sessions.SQLite)
	if got, err := resolveSessionWorkspacePath(context.Background(), t.TempDir(), reader, "owned"); !errors.Is(err, workspace.ErrSessionMissing) || got != "" {
		t.Fatalf("daemon path=%q err=%v, want fail closed", got, err)
	}
}

func TestResolveSessionWorkspacePathFailsClosedOnRuntimeLookupFailure(t *testing.T) {
	db := sessionHandlerDB(t)
	reader := sessions.NewReader(db, sessions.SQLite)
	// session_runtime is intentionally absent.  A missing routing table is a
	// deployment/schema failure for the cut-over, not evidence of a local
	// session, so the resolver must not select <root>/<session>/workspace.
	if got, err := resolveSessionWorkspacePath(context.Background(), t.TempDir(), reader, "owned"); !errors.Is(err, ErrDaemonLookupUnavailable) || got != "" {
		t.Fatalf("runtime lookup path=%q err=%v, want fail closed", got, err)
	}
}

func TestResolveSessionWorkspacePathFailsClosedForDaemonWithoutBinding(t *testing.T) {
	db := sessionHandlerDB(t)
	if _, err := db.Exec(`CREATE TABLE session_runtime (
		session_id TEXT PRIMARY KEY, runtime_type TEXT NOT NULL, daemon_id TEXT,
		agent_runtime_id TEXT, provider_thread_id TEXT, blade_home TEXT, bound_at TEXT NOT NULL
	)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO session_runtime (session_id, runtime_type, bound_at) VALUES ('owned', 'daemon', '2026-01-01T00:00:00Z')`); err != nil {
		t.Fatal(err)
	}
	reader := sessions.NewReader(db, sessions.SQLite)
	if got, err := resolveSessionWorkspacePath(context.Background(), t.TempDir(), reader, "owned"); !errors.Is(err, workspace.ErrSessionMissing) || got != "" {
		t.Fatalf("partial daemon path=%q err=%v, want fail closed", got, err)
	}
}

func TestDaemonAwareHandlerFailsClosedForDaemonRequests(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`
		CREATE TABLE session_runtime (
			session_id TEXT PRIMARY KEY, runtime_type TEXT NOT NULL, daemon_id TEXT,
			agent_runtime_id TEXT, provider_thread_id TEXT, blade_home TEXT, bound_at TEXT NOT NULL
		);
		INSERT INTO session_runtime (session_id, runtime_type, daemon_id, bound_at)
		VALUES ('s1', 'daemon', 'desktop-1', '2026-01-01T00:00:00Z');
	`); err != nil {
		t.Fatal(err)
	}
	reader := sessions.NewReader(db, sessions.SQLite)
	var localCalls int
	local := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		localCalls++
		w.WriteHeader(http.StatusTeapot)
	})
	h := daemonAwareHandler(local, reader)
	// This helper remains reserved for routes that need a daemon workspace
	// delegate; checkpoint routes intentionally do not use it.
	req := httptest.NewRequest(http.MethodGet, "/api/sessions/s1/files/a.txt", nil)
	req.SetPathValue("session_id", "s1")
	resp := httptest.NewRecorder()
	h.ServeHTTP(resp, req)
	if resp.Code != http.StatusNotImplemented || localCalls != 0 {
		t.Fatalf("status=%d local=%d body=%s", resp.Code, localCalls, resp.Body.String())
	}
}

func TestDaemonAwareHandlerNeverFallsThroughForIncompleteDaemonBinding(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`
		CREATE TABLE session_runtime (
			session_id TEXT PRIMARY KEY, runtime_type TEXT NOT NULL, daemon_id TEXT,
			agent_runtime_id TEXT, provider_thread_id TEXT, blade_home TEXT, bound_at TEXT NOT NULL
		);
		INSERT INTO session_runtime (session_id, runtime_type, daemon_id, bound_at)
		VALUES ('s1', 'native', NULL, '2026-01-01T00:00:00Z');
	`); err != nil {
		t.Fatal(err)
	}
	reader := sessions.NewReader(db, sessions.SQLite)
	var localCalls int
	local := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		localCalls++
		w.WriteHeader(http.StatusTeapot)
	})
	h := daemonAwareHandler(local, reader)
	req := httptest.NewRequest(http.MethodGet, "/api/sessions/s1/files/a.txt", nil)
	req.SetPathValue("session_id", "s1")
	resp := httptest.NewRecorder()
	h.ServeHTTP(resp, req)
	if resp.Code != http.StatusNotImplemented || localCalls != 0 {
		t.Fatalf("status=%d local=%d body=%s", resp.Code, localCalls, resp.Body.String())
	}
}

func TestDaemonAwareHandlerFailsClosedOnRuntimeLookupFailure(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	reader := sessions.NewReader(db, sessions.SQLite)
	var localCalls int
	local := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		localCalls++
		w.WriteHeader(http.StatusTeapot)
	})
	h := daemonAwareHandler(local, reader)
	req := httptest.NewRequest(http.MethodGet, "/api/sessions/s1/files/a.txt", nil)
	req.SetPathValue("session_id", "s1")
	resp := httptest.NewRecorder()
	h.ServeHTTP(resp, req)
	if resp.Code != http.StatusServiceUnavailable || localCalls != 0 {
		t.Fatalf("status=%d local=%d body=%s", resp.Code, localCalls, resp.Body.String())
	}
}

func TestDaemonAwareHandlerReturnsUnavailableWithoutClassifierOrProxy(t *testing.T) {
	localCalls := 0
	local := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		localCalls++
		w.WriteHeader(http.StatusTeapot)
	})
	h := daemonAwareHandler(local, nil)
	req := httptest.NewRequest(http.MethodGet, "/api/sessions/s1/files/a.txt", nil)
	req.SetPathValue("session_id", "s1")
	resp := httptest.NewRecorder()
	h.ServeHTTP(resp, req)
	if resp.Code != http.StatusServiceUnavailable || localCalls != 0 {
		t.Fatalf("status=%d local=%d body=%s", resp.Code, localCalls, resp.Body.String())
	}
}

func TestDaemonAwareAfterAuthDoesNotExposeRuntimeToUnauthenticatedCaller(t *testing.T) {
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	if _, err := database.Exec(`
		CREATE TABLE sessions(id TEXT PRIMARY KEY, user_id TEXT, shared BOOLEAN);
		CREATE TABLE session_runtime(session_id TEXT PRIMARY KEY, runtime_type TEXT NOT NULL,
			daemon_id TEXT, agent_runtime_id TEXT, provider_thread_id TEXT, blade_home TEXT,
			bound_at TEXT NOT NULL);
		INSERT INTO sessions VALUES ('s1', 'owner', 0);
		INSERT INTO session_runtime(session_id, runtime_type, daemon_id, bound_at)
		VALUES ('s1', 'daemon', 'desktop-1', '2026-01-01T00:00:00Z');
	`); err != nil {
		t.Fatal(err)
	}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"detail":"Not authenticated"}`))
	}))
	defer upstream.Close()
	client, err := auth.NewClient(upstream.URL, upstream.Client(), 0)
	if err != nil {
		t.Fatal(err)
	}
	reader := sessions.NewReader(database, sessions.SQLite)
	localCalls := 0
	local := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		localCalls++
		w.WriteHeader(http.StatusTeapot)
	})
	h := daemonAwareAfterAuth(local, reader, func(next http.Handler) http.Handler {
		return auth.RequireOwnedSession(client, database, next)
	})
	req := httptest.NewRequest(http.MethodGet, "/api/sessions/s1/checkpoints", nil)
	req.SetPathValue("session_id", "s1")
	resp := httptest.NewRecorder()
	h.ServeHTTP(resp, req)
	if resp.Code != http.StatusUnauthorized || localCalls != 0 {
		t.Fatalf("status=%d local=%d body=%s", resp.Code, localCalls, resp.Body.String())
	}
}

func TestWorkspaceHandlersMapSharedViewerRootToSessionLocalRoot(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"user_id":"viewer"}`))
	}))
	defer upstream.Close()
	client, err := auth.NewClient(upstream.URL, upstream.Client(), time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	if _, err := database.Exec("CREATE TABLE sessions(id TEXT PRIMARY KEY, user_id TEXT, shared BOOLEAN); INSERT INTO sessions VALUES ('s1', 'owner', 1)"); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	workspaceRoot := filepath.Join(root, "s1", "workspace")
	if err := os.MkdirAll(filepath.Join(workspaceRoot, ".root"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspaceRoot, ".root", "viewer.txt"), []byte("viewer-data"), 0o600); err != nil {
		t.Fatal(err)
	}
	ownerHome := filepath.Join(t.TempDir(), "owner-home")
	if err := os.MkdirAll(ownerHome, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ownerHome, "viewer.txt"), []byte("owner-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	h := NewWorkspaceFileHandlers(WorkspaceFileOptions{
		Root:     root,
		UserHome: func(context.Context, string, string) (string, error) { return ownerHome, nil },
		Auth:     client, Database: database,
	})
	req := httptest.NewRequest(http.MethodGet, "/api/sessions/s1/ls", nil)
	req.SetPathValue("session_id", "s1")
	req.SetPathValue("workspace_path", "/root")
	resp := httptest.NewRecorder()
	h.ListDirHandler().ServeHTTP(resp, req)
	if resp.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", resp.Code, resp.Body.String())
	}
	var items []workspace.ListEntry
	if err := json.Unmarshal(resp.Body.Bytes(), &items); err != nil {
		t.Fatalf("decode response=%q: %v", resp.Body.String(), err)
	}
	if len(items) != 1 || items[0].Name != "viewer.txt" || items[0].Path != "/root/viewer.txt" {
		t.Fatalf("items=%+v, want session-local .root entry", items)
	}
}

type ownerProbeDaemonDelegate struct{}

func (ownerProbeDaemonDelegate) ListDir(context.Context, string) ([]workspace.ListEntry, error) {
	return []workspace.ListEntry{}, nil
}

func (ownerProbeDaemonDelegate) ReadFile(context.Context, string) (DaemonFile, error) {
	return DaemonFile{}, nil
}

func TestWorkspaceHandlersUseSessionOwnerForSharedDaemonLookup(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"user_id":"viewer"}`))
	}))
	defer upstream.Close()
	client, err := auth.NewClient(upstream.URL, upstream.Client(), time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	if _, err := database.Exec("CREATE TABLE sessions(id TEXT PRIMARY KEY, user_id TEXT, shared BOOLEAN); INSERT INTO sessions VALUES ('s1', 'owner', 1)"); err != nil {
		t.Fatal(err)
	}
	var lookedUp string
	h := NewWorkspaceFileHandlers(WorkspaceFileOptions{
		Root: t.TempDir(), Auth: client, Database: database,
		DaemonSession: func(_ context.Context, sessionID, userID string) (DaemonFileDelegate, bool, error) {
			if sessionID != "s1" {
				t.Fatalf("unexpected session=%q", sessionID)
			}
			lookedUp = userID
			return ownerProbeDaemonDelegate{}, true, nil
		},
	})
	r := httptest.NewRequest(http.MethodGet, "/api/sessions/s1/ls?session_id=s1", nil)
	w := httptest.NewRecorder()
	h.ListDirHandler().ServeHTTP(w, r)
	if w.Code != http.StatusOK || lookedUp != "owner" {
		t.Fatalf("status=%d daemon lookup user=%q, want owner", w.Code, lookedUp)
	}
}

func TestWorkspaceHandlersSkipLocalVersionCheckForBSSWorkspace(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"user_id":"user-a"}`))
	}))
	defer upstream.Close()
	client, err := auth.NewClient(upstream.URL, upstream.Client(), time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	if _, err := database.Exec("CREATE TABLE sessions(id TEXT PRIMARY KEY, user_id TEXT, shared BOOLEAN); INSERT INTO sessions VALUES ('s1', 'user-a', 0)"); err != nil {
		t.Fatal(err)
	}
	versionChecks := 0
	classifications := 0
	h := NewWorkspaceFileHandlers(WorkspaceFileOptions{
		Root: t.TempDir(), Auth: client, Database: database,
		CheckWorkspaceVersion: func(context.Context, string) error {
			versionChecks++
			return errors.New("local workspace metadata is absent")
		},
		DaemonSession: func(_ context.Context, sessionID, userID string) (DaemonFileDelegate, bool, error) {
			classifications++
			if sessionID != "s1" || userID != "user-a" {
				t.Fatalf("unexpected BSS lookup session=%q user=%q", sessionID, userID)
			}
			return ownerProbeDaemonDelegate{}, true, nil
		},
	})
	r := httptest.NewRequest(http.MethodGet, "/api/sessions/s1/ls/?session_id=s1", nil)
	r.Header.Set("Authorization", "Bearer test")
	w := httptest.NewRecorder()
	h.ListDirHandler().ServeHTTP(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("BSS list failed before delegate: status=%d body=%q", w.Code, w.Body.String())
	}
	if versionChecks != 0 || classifications != 1 {
		t.Fatalf("local version checks=%d, BSS classifications=%d; want 0 and 1", versionChecks, classifications)
	}
}

func TestHistoryRoutesAreRegisteredAsGetOnly(t *testing.T) {
	want := map[string]bool{
		"/api/sessions/extra_info/by_task/{task_id}":  false,
		"/api/sessions/{session_id}/upset_extra_info": false,
		"/api/sessions/{session_id}/extra_info":       false,
		"/api/sessions/{session_id}/messages":         false,
		"/api/sessions/{session_id}/turns":            false,
		"/api/sessions/{session_id}/history":          false,
		"/api/sessions":                               false,
		"/api/sessions/{session_id}":                  false,
		"/api/search":                                 false,
	}
	seenCount := 0
	for _, candidate := range routes {
		seen, ok := want[candidate.path]
		if !ok {
			continue
		}
		if seen {
			t.Fatalf("duplicate history route %q", candidate.path)
		}
		seenCount++
		want[candidate.path] = true
		if len(candidate.methods) != 1 {
			t.Fatalf("route %q methods=%v want one method", candidate.path, candidate.methods)
		}
		if candidate.path == "/api/sessions/{session_id}/upset_extra_info" {
			if candidate.methods[0] != http.MethodPost {
				t.Fatalf("route %q methods=%v want POST only", candidate.path, candidate.methods)
			}
		} else if candidate.methods[0] != http.MethodGet {
			t.Fatalf("route %q methods=%v want GET only", candidate.path, candidate.methods)
		}
	}
	if seenCount != len(want) {
		t.Fatalf("history routes=%d want %d", seenCount, len(want))
	}
	for path, seen := range want {
		if !seen {
			t.Fatalf("required route %q is missing", path)
		}
	}
}

func TestRouterDispatchesDynamicGetAndFallsBackForOtherMethods(t *testing.T) {
	oldHandlers := make([]http.Handler, len(routes))
	for i := range routes {
		oldHandlers[i] = routes[i].handler
	}
	defer func() {
		for i := range routes {
			routes[i].handler = oldHandlers[i]
		}
	}()
	for i := range routes {
		if routes[i].path != "/api/sessions/{session_id}/messages" {
			continue
		}
		routes[i].handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/plain")
			_, _ = w.Write([]byte("go:" + r.PathValue("session_id")))
		})
	}
	python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("python:" + r.Method))
	}))
	defer python.Close()
	upstream, err := url.Parse(python.URL)
	if err != nil {
		t.Fatal(err)
	}
	proxy := httputil.NewSingleHostReverseProxy(upstream)
	getResponse := httptest.NewRecorder()
	router(proxy).ServeHTTP(getResponse, httptest.NewRequest(http.MethodGet, "/api/sessions/session-1/messages", nil))
	if getResponse.Code != http.StatusOK || getResponse.Body.String() != "go:session-1" {
		t.Fatalf("GET status=%d body=%q", getResponse.Code, getResponse.Body.String())
	}
	postResponse := httptest.NewRecorder()
	router(proxy).ServeHTTP(postResponse, httptest.NewRequest(http.MethodPost, "/api/sessions/session-1/messages", nil))
	if postResponse.Code != http.StatusOK || postResponse.Body.String() != "python:POST" {
		t.Fatalf("POST status=%d body=%q", postResponse.Code, postResponse.Body.String())
	}
	optionsResponse := httptest.NewRecorder()
	router(proxy).ServeHTTP(optionsResponse, httptest.NewRequest(http.MethodOptions, "/api/sessions/session-1/messages", nil))
	if optionsResponse.Code != http.StatusOK || optionsResponse.Body.String() != "python:OPTIONS" {
		t.Fatalf("OPTIONS status=%d body=%q", optionsResponse.Code, optionsResponse.Body.String())
	}
}

func TestRouterKeepsUnknownAndWrongMethodRequestsOutOfGoHandler(t *testing.T) {
	oldHandlers := make([]http.Handler, len(routes))
	var called atomic.Bool
	for i := range routes {
		oldHandlers[i] = routes[i].handler
		routes[i].handler = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			called.Store(true)
			_, _ = w.Write([]byte("unexpected go handler"))
		})
	}
	defer func() {
		for i := range routes {
			routes[i].handler = oldHandlers[i]
		}
	}()
	python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"method":"` + r.Method + `","path":"` + r.URL.Path + `"}`))
	}))
	defer python.Close()
	upstream, err := url.Parse(python.URL)
	if err != nil {
		t.Fatal(err)
	}
	proxy := httputil.NewSingleHostReverseProxy(upstream)
	for _, tc := range []struct {
		name, method, path string
	}{
		{name: "options on Go route", method: http.MethodOptions, path: "/api/sessions/s1/history"},
		{name: "unknown route", method: http.MethodGet, path: "/api/sessions/s1/not-history"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			response := httptest.NewRecorder()
			router(proxy).ServeHTTP(response, httptest.NewRequest(tc.method, tc.path, nil))
			if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), `"path":"`+tc.path+`"`) {
				t.Fatalf("status=%d body=%q", response.Code, response.Body.String())
			}
		})
	}
	if called.Load() {
		t.Fatal("Go handler unexpectedly received request")
	}
}

func TestRouterRedirectsHistoryTrailingSlashAndPreservesQuery(t *testing.T) {
	response := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/sessions/s1/history/?tab=all", nil)
	router(nil).ServeHTTP(response, request)
	if response.Code != http.StatusTemporaryRedirect {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
	if got, want := response.Header().Get("Location"), "/api/sessions/s1/history?tab=all"; got != want {
		t.Fatalf("location=%q want %q", got, want)
	}
	unknown := httptest.NewRecorder()
	router(nil).ServeHTTP(unknown, httptest.NewRequest(http.MethodGet, "/api/sessions/s1/unknown/", nil))
	if unknown.Code != http.StatusNotFound {
		t.Fatalf("unknown trailing slash status=%d", unknown.Code)
	}
}

func TestHistoryRouteMatchingKeepsUnsafeSessionIDsForHandlerValidation(t *testing.T) {
	pattern := "/api/sessions/{session_id}/messages"
	for _, tc := range []struct {
		raw, wantPath, wantID string
	}{
		{raw: "/api/sessions/foo%5Cbar/messages", wantPath: "/api/sessions/foo\\bar/messages", wantID: "foo\\bar"},
		{raw: "/api/sessions/%2E%2E/messages", wantPath: "/api/sessions/../messages", wantID: ".."},
	} {
		request := httptest.NewRequest(http.MethodGet, tc.raw, nil)
		if request.URL.Path != tc.wantPath {
			t.Fatalf("raw=%s path=%q want %q", tc.raw, request.URL.Path, tc.wantPath)
		}
		values, matched := routeMatch(pattern, request.URL.Path)
		if !matched || values["session_id"] != tc.wantID {
			t.Fatalf("raw=%s matched=%v values=%v", tc.raw, matched, values)
		}
		if got := validSessionID(values["session_id"]); got != "" {
			t.Fatalf("unsafe session id %q was accepted as %q", values["session_id"], got)
		}
	}
	request := httptest.NewRequest(http.MethodGet, "/api/sessions/foo%2Fbar/messages", nil)
	if _, matched := routeMatch(pattern, request.URL.Path); matched {
		t.Fatalf("encoded slash unexpectedly matched path %q", request.URL.Path)
	}
}

func TestNginxLocationUsesDynamicSegmentAndOptionalSlash(t *testing.T) {
	got, err := nginxLocation("/api/sessions/{session_id}/history")
	if err != nil {
		t.Fatal(err)
	}
	if want := `location ~ ^/api/sessions/[^/]+/history/?$`; got != want {
		t.Fatalf("location=%q want %q", got, want)
	}
}

func TestWorkspaceWildcardRouteBoundaries(t *testing.T) {
	tests := []struct {
		name    string
		pattern string
		path    string
		matched bool
		key     string
		value   string
	}{
		{
			name:    "file path requires the converter separator",
			pattern: "/api/sessions/{session_id}/files/{file_path...}",
			path:    "/api/sessions/s1/files",
		},
		{
			name:    "empty file path after slash",
			pattern: "/api/sessions/{session_id}/files/{file_path...}",
			path:    "/api/sessions/s1/files/",
			matched: true,
			key:     "file_path",
		},
		{
			name:    "file path slash is preserved",
			pattern: "/api/sessions/{session_id}/files/{file_path...}",
			path:    "/api/sessions/s1/files//",
			matched: true,
			key:     "file_path",
			value:   "/",
		},
		{
			name:    "file path keeps trailing slash",
			pattern: "/api/sessions/{session_id}/files/{file_path...}",
			path:    "/api/sessions/s1/files/docs/note.txt/",
			matched: true,
			key:     "file_path",
			value:   "docs/note.txt/",
		},
		{
			name:    "rename does not steal a literal filename",
			pattern: "/api/sessions/{session_id}/files/{file_path...}/rename",
			path:    "/api/sessions/s1/files/rename",
		},
		{
			name:    "rename accepts an explicitly empty path",
			pattern: "/api/sessions/{session_id}/files/{file_path...}/rename",
			path:    "/api/sessions/s1/files//rename",
			matched: true,
			key:     "file_path",
		},
		{
			name:    "rename path slash is not an alias",
			pattern: "/api/sessions/{session_id}/files/{file_path...}/rename",
			path:    "/api/sessions/s1/files/docs/rename/",
			matched: true, // routeMatch captures it; routeMatches applies slash policy.
			key:     "file_path",
			value:   "docs",
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			values, got := routeMatch(test.pattern, test.path)
			if got != test.matched {
				t.Fatalf("routeMatch(%q,%q)=%v values=%v want %v", test.pattern, test.path, got, values, test.matched)
			}
			if test.matched && test.key != "" && values[test.key] != test.value {
				t.Fatalf("wildcard value=%v want %q", values, test.value)
			}
		})
	}

	rename := route{path: "/api/sessions/{session_id}/files/{file_path...}/rename", methods: []string{http.MethodPost}}
	if routeMatches(rename, "/api/sessions/s1/files/docs/rename/") {
		t.Fatal("rename route must reject a trailing slash after its literal suffix")
	}
	for _, path := range []string{
		"/api/sessions/s1/files/",
		"/api/sessions/s1/serve/",
		"/api/sessions/s1/download-dir/",
	} {
		if !routeForPath(path) {
			t.Fatalf("path-converter route did not accept empty wildcard: %q", path)
		}
	}
	for _, path := range []string{
		"/api/sessions/s1/files",
		"/api/sessions/s1/serve",
	} {
		if routeForPath(path) {
			t.Fatalf("path-converter route must leave no-slash empty path to Python: %q", path)
		}
	}
}

func TestWorkspaceRouteTrailingSlashAliases(t *testing.T) {
	for _, path := range []string{
		"/api/sessions/s1/ls/",
		"/api/sessions/s1/upload/",
	} {
		if !routeForPath(path) {
			t.Fatalf("slash alias is not owned: %q", path)
		}
		response := httptest.NewRecorder()
		if redirectTrailingSlash(response, httptest.NewRequest(http.MethodGet, path, nil)) {
			t.Fatalf("slash alias was redirected: %q -> %q", path, response.Header().Get("Location"))
		}
	}
}

func TestWorkspaceActionTrailingSlashDispatchesByMethod(t *testing.T) {
	// The action location in nginx also receives the generic file methods. Go
	// must then preserve the file-path interpretation for those methods while
	// applying FastAPI's redirect-slashes behavior to POST actions.
	table := cloneRoutes(routes)
	var genericCalls, actionCalls int
	for i := range table {
		switch table[i].path {
		case "/api/sessions/{session_id}/files/{file_path...}":
			table[i].handler = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				genericCalls++
				w.WriteHeader(http.StatusAccepted)
			})
		case "/api/sessions/{session_id}/files/{file_path...}/rename":
			table[i].handler = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				actionCalls++
				w.WriteHeader(http.StatusCreated)
			})
		}
	}
	h := routerWithRoutes(table, nil)

	post := httptest.NewRecorder()
	h.ServeHTTP(post, httptest.NewRequest(http.MethodPost, "/api/sessions/s1/files/docs/rename/", nil))
	if post.Code != http.StatusTemporaryRedirect {
		t.Fatalf("POST action slash status=%d location=%q", post.Code, post.Header().Get("Location"))
	}
	if got, want := post.Header().Get("Location"), "/api/sessions/s1/files/docs/rename"; got != want {
		t.Fatalf("POST action slash location=%q want %q", got, want)
	}

	get := httptest.NewRecorder()
	h.ServeHTTP(get, httptest.NewRequest(http.MethodGet, "/api/sessions/s1/files/docs/rename/", nil))
	if get.Code != http.StatusAccepted || genericCalls != 1 || actionCalls != 0 {
		t.Fatalf("GET file slash status=%d generic=%d action=%d", get.Code, genericCalls, actionCalls)
	}

	put := httptest.NewRecorder()
	h.ServeHTTP(put, httptest.NewRequest(http.MethodPut, "/api/sessions/s1/files/docs/rename/", nil))
	if put.Code != http.StatusAccepted || genericCalls != 2 || actionCalls != 0 {
		t.Fatalf("PUT file slash status=%d generic=%d action=%d", put.Code, genericCalls, actionCalls)
	}
}

func TestNginxWildcardLocationsAllowEmptyPathConverter(t *testing.T) {
	output := captureStdout(t, generateNginxLocations)
	for _, want := range []string{
		`location ~ ^/api/sessions/[^/]+/files/.*/?$`,
		`location ~ ^/api/sessions/[^/]+/serve/.*/?$`,
		`location ~ ^/api/sessions/[^/]+/download-dir/.*/?$`,
	} {
		if !strings.Contains(output, want) {
			t.Fatalf("generated nginx locations missing %q:\n%s", want, output)
		}
	}
	for _, want := range []string{
		`location ~ ^/api/sessions/[^/]+/files/.*/rename/?$`,
		`location ~ ^/api/sessions/[^/]+/files/.*/copy/?$`,
	} {
		if !strings.Contains(output, want) {
			t.Fatalf("action location must accept a trailing slash: %q:\n%s", want, output)
		}
	}
	if strings.Contains(output, "/download-dir/?$") {
		t.Fatalf("download-dir no-slash base route must remain on Python for its 307:\n%s", output)
	}
}

func TestNginxActionLocationsDispatchOverlappingMethods(t *testing.T) {
	output := captureStdout(t, generateNginxMaps)
	for _, want := range []string{
		"map $request_method $ba_delete_get_post_put {",
		"    GET http://blade_agent_go;",
		"    PUT http://blade_agent_go;",
		"    DELETE http://blade_agent_go;",
		"    POST http://blade_agent_go;",
	} {
		if !strings.Contains(output, want) {
			t.Fatalf("action dispatch map missing %q:\n%s", want, output)
		}
	}
}

func TestPublicSharingFilterRemovesOnlyPublicShareRoutes(t *testing.T) {
	filtered := filterPublicSharingRoutes(routes)
	for _, path := range []string{
		"/api/sessions/{session_id}/share",
		"/api/sessions/{session_id}/share/{token}",
		"/api/share/{token}",
	} {
		if routeForPathIn(filtered, path) {
			t.Fatalf("public sharing route remained disabled: %q", path)
		}
	}
	if !routeForPathIn(filtered, "/api/sessions/s1/share-file") {
		t.Fatal("share-file must remain available when public links are disabled")
	}
}

func TestPrepareConfigDoesNotOwnPluginActivation(t *testing.T) {
	table := []route{{path: pluginConfigPreparePath, methods: []string{http.MethodPost}, handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.PathValue("name") != "demo" {
			t.Error("plugin name includes action", r.PathValue("name"))
		}
		w.WriteHeader(http.StatusOK)
	})}}
	fallback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusAccepted) }))
	defer fallback.Close()
	target, _ := url.Parse(fallback.URL)
	handler := routerWithRoutes(table, httputil.NewSingleHostReverseProxy(target))
	for _, test := range []struct {
		action string
		status int
	}{{"prepare-config", 200}, {"activation", 202}} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/sessions/s/plugins/demo:"+test.action, nil))
		if w.Code != test.status {
			t.Fatal(test.action, w.Code, w.Body)
		}
	}
	location, err := nginxLocation(pluginConfigPreparePath)
	if err != nil {
		t.Fatal(err)
	}
	expression, err := regexp.Compile(strings.TrimPrefix(location, "location ~ "))
	if err != nil {
		t.Fatal(location, err)
	}
	for _, action := range []string{"prepare-config", "activation"} {
		if got := expression.MatchString("/api/sessions/s/plugins/demo:" + action); got != (action == "prepare-config") {
			t.Fatal("nginx action ownership", action, location)
		}
	}
}
