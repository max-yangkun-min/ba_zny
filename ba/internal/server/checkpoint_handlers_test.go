package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestCheckpointHandlerReturnsPythonShape(t *testing.T) {
	h, err := NewCheckpointHandler(CheckpointLoaderFunc(func(_ context.Context, id string) (sessions.History, error) {
		if id != "s1" {
			t.Fatalf("id=%q", id)
		}
		b, _ := json.Marshal(map[string]any{"role": "user", "content": "hello"})
		return sessions.History{Entries: []sessions.Entry{{Kind: "message", ID: "m1", Message: b}}}, nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/api/sessions/s1/checkpoints", nil)
	h.Checkpoints(r, req)
	if r.Code != 200 {
		t.Fatalf("status=%d body=%s", r.Code, r.Body.String())
	}
	var payload sessions.CheckpointList
	if err := json.Unmarshal(r.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.Nodes) != 1 || payload.Nodes[0].ContentPreview != "hello" {
		t.Fatalf("payload=%+v", payload)
	}
}

func TestCheckpointHandlerRejectsUnsafeSessionID(t *testing.T) {
	h, _ := NewCheckpointHandler(CheckpointLoaderFunc(func(context.Context, string) (sessions.History, error) {
		t.Fatal("loader called")
		return sessions.History{}, nil
	}))
	r := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/api/sessions/%2e%2e/checkpoints", nil)
	h.Checkpoints(r, req)
	if r.Code != 400 {
		t.Fatalf("status=%d", r.Code)
	}
}

func TestCheckpointRouteAllowsMetadataOnlyDaemonSession(t *testing.T) {
	db := sessionHandlerDB(t)
	if _, err := db.Exec(`CREATE TABLE session_runtime (
		session_id TEXT PRIMARY KEY, runtime_type TEXT NOT NULL, daemon_id TEXT,
		agent_runtime_id TEXT, provider_thread_id TEXT, blade_home TEXT, bound_at TEXT NOT NULL
	); INSERT INTO session_runtime(session_id,runtime_type,daemon_id,bound_at)
	VALUES ('owned','daemon','desktop-1','2026-01-01T00:00:00Z')`); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	historyRoot := filepath.Join(root, "owned", ".blade", "history")
	if err := os.MkdirAll(historyRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	message, err := json.Marshal(map[string]any{"role": "user", "content": "desktop history"})
	if err != nil {
		t.Fatal(err)
	}
	line, err := json.Marshal(sessions.Entry{Kind: "message", ID: "m1", Message: message, Timestamp: "2026-01-01T00:00:00Z"})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(historyRoot, "session.jsonl"), append(line, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}
	loader := NewFileCheckpointLoader(root)
	h, err := NewCheckpointHandler(loader)
	if err != nil {
		t.Fatal(err)
	}
	client := sessionHandlerAuth(t, "u1")
	wrapped := auth.RequireOwnedSession(client, db, http.HandlerFunc(h.Checkpoints))
	req := httptest.NewRequest(http.MethodGet, "/api/sessions/owned/checkpoints", nil)
	resp := httptest.NewRecorder()
	wrapped.ServeHTTP(resp, req)
	if resp.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", resp.Code, resp.Body.String())
	}
	var payload sessions.CheckpointList
	if err := json.Unmarshal(resp.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.Nodes) != 1 || payload.Nodes[0].ContentPreview != "desktop history" {
		t.Fatalf("payload=%+v", payload)
	}
}
