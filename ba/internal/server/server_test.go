package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
	_ "modernc.org/sqlite"
)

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

func TestRouterReturnsJSON404(t *testing.T) {
	r := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/anything", nil)
	router(nil).ServeHTTP(r, req)
	if r.Code != 404 || !strings.Contains(r.Header().Get("Content-Type"), "application/json") || !strings.Contains(r.Body.String(), "route not found") {
		t.Fatalf("unexpected response: %d %s %q", r.Code, r.Header().Get("Content-Type"), r.Body.String())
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
