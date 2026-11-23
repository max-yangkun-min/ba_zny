package server

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

type fakeSessionOwnerReader struct {
	mu       sync.Mutex
	sessions map[string]*sessions.Session
	err      error
	calls    []string
}

func (r *fakeSessionOwnerReader) Get(_ context.Context, id string) (*sessions.Session, error) {
	r.mu.Lock()
	r.calls = append(r.calls, id)
	r.mu.Unlock()
	if r.err != nil {
		return nil, r.err
	}
	return r.sessions[id], nil
}

func sessionUserID(value string) *string { return &value }

func TestSessionVersionPathResolverUsesLocalSanitizedOwnerHome(t *testing.T) {
	workspace := t.TempDir()
	reader := &fakeSessionOwnerReader{sessions: map[string]*sessions.Session{
		"session-1": {ID: "session-1", UserID: sessionUserID("alice@example.com/..")},
	}}
	resolver, err := newSessionVersionPathResolverWithOptions(reader, workspace, sessionVersionResolverOptions{})
	if err != nil {
		t.Fatal(err)
	}
	got, err := resolver.Resolve(context.Background(), "session-1")
	if err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(workspace, "users", "alice-example.com-", ".blade", "runtime", "session-1", "version")
	if got != want {
		t.Fatalf("path=%q want %q", got, want)
	}
	rel, relErr := filepath.Rel(workspace, got)
	if relErr != nil || rel == ".." || len(rel) >= 3 && rel[:3] == ".."+string(filepath.Separator) {
		t.Fatal("owner path escaped workspace")
	}
}

func TestSessionVersionPathResolverKeepsOwnerlessFallback(t *testing.T) {
	reader := &fakeSessionOwnerReader{sessions: map[string]*sessions.Session{
		"ownerless": {ID: "ownerless"},
	}}
	resolver, err := newSessionVersionPathResolverWithOptions(reader, t.TempDir(), sessionVersionResolverOptions{})
	if err != nil {
		t.Fatal(err)
	}
	got, err := resolver.Resolve(context.Background(), "ownerless")
	if err != nil || got != "" {
		t.Fatalf("path=%q err=%v, want empty ownerless result", got, err)
	}
}

func TestFileHistoryLoaderRejectsNewerOwnerRuntimeVersion(t *testing.T) {
	workspace := t.TempDir()
	sessionID := "session-1"
	historyDir := filepath.Join(workspace, sessionID, ".blade", "history")
	if err := os.MkdirAll(filepath.Join(workspace, sessionID, "workspace"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(historyDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(historyDir, "session.jsonl"), []byte(`{"kind":"message","id":"m"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	reader := &fakeSessionOwnerReader{sessions: map[string]*sessions.Session{
		sessionID: {ID: sessionID, UserID: sessionUserID("owner@example.com")},
	}}
	resolver, err := newSessionVersionPathResolverWithOptions(reader, workspace, sessionVersionResolverOptions{})
	if err != nil {
		t.Fatal(err)
	}
	versionPath, err := resolver.Resolve(context.Background(), sessionID)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(versionPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(versionPath, []byte("2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	loader := NewFileHistoryLoader(workspace).WithVersionPathResolver(resolver.Resolve)
	handler, err := NewHistoryHandler(loader, nil)
	if err != nil {
		t.Fatal(err)
	}
	response := httptest.NewRecorder()
	handler.Messages(response, requestForHistory("/api/sessions/"+sessionID+"/messages"))
	if response.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d body=%s, want newer-owner error", response.Code, response.Body.String())
	}
	if !errors.Is(loader.WorkspaceVersion(context.Background(), sessionID), sessions.ErrWorkspaceVersionTooNew) {
		t.Fatal("workspace version did not reject the newer owner runtime")
	}
}

func TestSessionVersionPathResolverUsesBladeOSOwnerMappingAndCachesIt(t *testing.T) {
	var mu sync.Mutex
	lookups := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/internal/resolve-user" || r.URL.Query().Get("sub") != "oauth|alice" {
			t.Fatalf("lookup path=%q query=%q", r.URL.Path, r.URL.RawQuery)
		}
		if got := r.Header.Get("Authorization"); got != "Bearer test-service-token" {
			t.Fatalf("authorization=%q", got)
		}
		mu.Lock()
		lookups++
		mu.Unlock()
		_, _ = w.Write([]byte(`{"user_id":42}`))
	}))
	defer server.Close()

	workspace, userFiles := t.TempDir(), t.TempDir()
	reader := &fakeSessionOwnerReader{sessions: map[string]*sessions.Session{
		"session-1": {ID: "session-1", UserID: sessionUserID("oauth|alice")},
	}}
	resolver, err := newSessionVersionPathResolverWithOptions(reader, workspace, sessionVersionResolverOptions{
		UserFilesRoot:  userFiles,
		OSBaseURL:      server.URL,
		OSServiceToken: "test-service-token",
	})
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		got, resolveErr := resolver.Resolve(context.Background(), "session-1")
		if resolveErr != nil {
			t.Fatal(resolveErr)
		}
		want := filepath.Join(userFiles, "42", ".blade", "runtime", "session-1", "version")
		if got != want {
			t.Fatalf("path=%q want %q", got, want)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if lookups != 1 {
		t.Fatalf("Blade OS lookups=%d want cached single lookup", lookups)
	}
}

func TestSessionVersionPathResolverFailsClosedWhenBladeOSLookupFails(t *testing.T) {
	server := httptest.NewServer(http.NotFoundHandler())
	defer server.Close()
	reader := &fakeSessionOwnerReader{sessions: map[string]*sessions.Session{
		"session-1": {ID: "session-1", UserID: sessionUserID("oauth|alice")},
	}}
	resolver, err := newSessionVersionPathResolverWithOptions(reader, t.TempDir(), sessionVersionResolverOptions{
		OSBaseURL: server.URL,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := resolver.Resolve(context.Background(), "session-1"); err == nil {
		t.Fatal("Blade OS lookup failure unexpectedly fell back to local UUID path")
	}
}

func TestSessionVersionPathResolverRejectsUnsafeIDsAndReaderErrors(t *testing.T) {
	reader := &fakeSessionOwnerReader{err: errors.New("database unavailable")}
	resolver, err := newSessionVersionPathResolverWithOptions(reader, t.TempDir(), sessionVersionResolverOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := resolver.Resolve(context.Background(), "../escape"); !errors.Is(err, ErrHistorySessionID) {
		t.Fatalf("unsafe id err=%v", err)
	}
	if _, err := resolver.Resolve(context.Background(), "safe"); err == nil || !errors.Is(err, reader.err) {
		t.Fatalf("reader err=%v, want wrapped database error", err)
	}
}

func TestHistoryVersionBladeOSFailureIsRetryableAndCooledDown(t *testing.T) {
	var calls, status atomic.Int32
	status.Store(http.StatusServiceUnavailable)
	osServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		code := int(status.Load())
		w.WriteHeader(code)
		if code == http.StatusOK {
			_, _ = w.Write([]byte(`{"user_id":42}`))
		}
	}))
	defer osServer.Close()
	reader := &fakeSessionOwnerReader{sessions: map[string]*sessions.Session{
		"s1": {ID: "s1", UserID: sessionUserID("owner")},
	}}
	resolver, err := newSessionVersionPathResolverWithOptions(reader, t.TempDir(), sessionVersionResolverOptions{OSBaseURL: osServer.URL})
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		_, err := resolver.Resolve(context.Background(), "s1")
		w := httptest.NewRecorder()
		historyError(w, err)
		if w.Code != http.StatusServiceUnavailable {
			t.Fatalf("history status = %d, error = %v", w.Code, err)
		}
	}
	if calls.Load() != 1 {
		t.Fatalf("Blade OS called %d times during cooldown", calls.Load())
	}
	delete(resolver.retryAfter, "owner")
	status.Store(http.StatusOK)
	if got, err := resolver.ResolveUserID(context.Background(), "owner"); got != "42" || err != nil {
		t.Fatalf("resolution after cooldown = %q, %v", got, err)
	}
}
