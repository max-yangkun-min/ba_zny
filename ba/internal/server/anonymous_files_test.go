package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
)

func TestAnonymousNativeFilesCannotRunWithViewerOrigin(t *testing.T) {
	id := "00112233-4455-4677-8899-aabbccddeeff"
	owner := "anonymous-" + id
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"user_id":"` + owner + `"}`))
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
	if _, err := database.Exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, user_id TEXT, shared BOOLEAN); INSERT INTO sessions VALUES (?, ?, 0)`, id, owner); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	dir := filepath.Join(root, id, "workspace")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "active.svg"), []byte(`<svg xmlns="http://www.w3.org/2000/svg"><script>fetch('/api/auth/me')</script></svg>`), 0o600); err != nil {
		t.Fatal(err)
	}
	handlers := NewWorkspaceFileHandlers(WorkspaceFileOptions{Root: root, Auth: client, Database: database})
	request := httptest.NewRequest(http.MethodGet, "/api/sessions/"+id+"/files/active.svg?session_id="+id, nil)
	response := httptest.NewRecorder()
	handlers.ReadFileHandler().ServeHTTP(response, request)
	if response.Code != http.StatusOK || !strings.Contains(response.Header().Get("Content-Type"), "image/svg+xml") {
		t.Fatalf("status=%d headers=%v", response.Code, response.Header())
	}
	if response.Header().Get("Content-Security-Policy") != "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:" || response.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("unprotected active content: %v", response.Header())
	}
}

func TestAnonymousSessionDetailNeverProjectsEnvironment(t *testing.T) {
	id := "00112233-4455-4677-8899-aabbccddeeff"
	handler := &SessionHandler{}
	for _, owner := range []string{"anonymous-" + id, "ordinary-owner"} {
		session := sessions.Session{ID: id, UserID: &owner, SessionEnv: json.RawMessage(`{"API_KEY":"private"}`)}
		payload, err := handler.sessionPayload(context.Background(), session, owner, true)
		if err != nil {
			t.Fatal(err)
		}
		_, exposed := payload["env"]
		if exposed != (owner == "ordinary-owner") {
			t.Fatalf("owner=%s env exposed=%v", owner, exposed)
		}
	}
}
