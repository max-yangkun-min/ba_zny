package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/host/users"
)

func TestRunnerHooksScopesCredentialsAndAuthErrors(t *testing.T) {
	var calls atomic.Int32
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Path != "/api/registry/installed" {
			t.Errorf("unexpected Hub route %q", r.URL.Path)
		}
		switch r.Header.Get("Authorization") {
		case "Bearer fallback":
			_, _ = w.Write([]byte(`{"hooks":[]}`))
		case "Bearer sk-blade-v3-managed":
			w.WriteHeader(http.StatusUnauthorized)
		default:
			t.Error("incorrect Hub credential")
			w.WriteHeader(http.StatusForbidden)
		}
	}))
	defer hub.Close()
	t.Setenv("BLADE_SERVICE_HUB_URL", hub.URL)
	db := sessionHandlerDB(t)
	workspace, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	newMux := func(workspace string) *http.ServeMux {
		mux := http.NewServeMux()
		registerRunnerHooks(mux, workspace, sessions.NewReader(db, sessions.SQLite), &users.Store{DB: db}, nil, nil)
		return mux
	}
	mux := newMux(workspace)
	call := func(user, token string, expected int) {
		t.Helper()
		body, _ := json.Marshal(map[string]string{"session_id": "owned", "user_id": user, "registry_token": token})
		response := httptest.NewRecorder()
		mux.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/internal/runner/hooks", strings.NewReader(string(body))))
		if response.Code != expected {
			t.Fatalf("status=%d want=%d: %s", response.Code, expected, response.Body.String())
		}
	}
	call("u2", "fallback", http.StatusForbidden)
	call("u1", "fallback", http.StatusServiceUnavailable)
	if calls.Load() != 0 {
		t.Fatal("ownership or PAT error fell through to Hub")
	}
	if _, err := db.Exec(`CREATE TABLE user_api_keys(user_id TEXT, revoked_at TEXT, plaintext TEXT, key_prefix TEXT, managed BOOLEAN, created_at TEXT)`); err != nil {
		t.Fatal(err)
	}
	call("u1", "", http.StatusOK)
	if calls.Load() != 0 {
		t.Fatal("no credential called Hub")
	}
	call("u1", "fallback", http.StatusOK)
	if _, err := db.Exec(`INSERT INTO user_api_keys VALUES ('u1',NULL,'sk-blade-v3-managed','sk-blade-v3-',TRUE,'2026-01-01')`); err != nil {
		t.Fatal(err)
	}
	mux = newMux(filepath.Join(workspace, "fresh"))
	call("u1", "fallback", http.StatusUnauthorized)
	if calls.Load() != 2 {
		t.Fatalf("incorrect Hub call count: %d", calls.Load())
	}
}
