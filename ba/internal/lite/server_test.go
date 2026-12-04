package lite

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	_ "modernc.org/sqlite"
)

const testDDL = `CREATE TABLE sessions (id TEXT PRIMARY KEY,intent TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,plan_summary TEXT,user_id TEXT,solution_id TEXT,solution_identity_json TEXT,biz_role_id TEXT,model TEXT,shared INTEGER,replay_state TEXT,is_pinned INTEGER,pinned_at TEXT,is_example INTEGER,memory_enabled INTEGER,is_persistent INTEGER,is_headless INTEGER,session_env TEXT,compaction_ratio REAL,workspace_id TEXT,workspace_path TEXT,disable_tools_json TEXT,ba_version TEXT,sandbox_version TEXT,chat_group_id TEXT,initiator TEXT,parent_session_id TEXT,subagent_name TEXT,subagent_create_request_id TEXT,subagent_isolation TEXT,subagent_readonly BOOLEAN NOT NULL DEFAULT FALSE,runtime_kind TEXT NOT NULL DEFAULT 'sandbox');
CREATE TABLE scheduled_task_sessions(session_id TEXT PRIMARY KEY,task_id TEXT,context_json TEXT);
CREATE TABLE session_shares(token TEXT PRIMARY KEY,session_id TEXT,created_by TEXT,created_at TEXT,expires_at TEXT,revoked INTEGER);
CREATE TABLE session_index_migrations(name TEXT PRIMARY KEY,version INTEGER,applied_at TEXT)`

func testReader(t *testing.T) *sessions.Reader {
	t.Helper()
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	database.SetMaxOpenConns(1)
	t.Cleanup(func() { database.Close() })
	if _, err := database.Exec(testDDL); err != nil {
		t.Fatal(err)
	}
	if _, err := database.Exec(`INSERT INTO sessions
		(id,intent,status,created_at,updated_at,user_id,shared,is_pinned,is_example,memory_enabled,is_headless,disable_tools_json,subagent_readonly)
		VALUES ('s1','hi','running','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','u1',0,0,0,0,0,'[]',0)`); err != nil {
		t.Fatal(err)
	}
	return sessions.NewReader(database, sessions.SQLite)
}

func lookupStub() serverapi.Lookup {
	return serverapi.Lookup{SessionID: "s1", UserID: "u1"}
}

func stubServer(t *testing.T, handler http.HandlerFunc) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	return server
}

// TestPrepareRunUsesOnlyNarrowEndpoints is the central guarantee of this
// runtime: a lite run asks for a profile and a context and never reaches the
// sandbox preparation path. A regression here would be invisible in behaviour
// while reintroducing the full preparation cost on every message.
func TestPrepareRunUsesOnlyNarrowEndpoints(t *testing.T) {
	var seen []string
	server := stubServer(t, func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.URL.Path)
		switch r.URL.Path {
		case "/internal/lite/profile":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"provider": "openai", "model": "m", "base_url": "https://example.invalid", "api_key": "k",
			})
		case "/internal/lite/context":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"system_prompt": "prompt",
				"atoms":         []any{},
				"tools":         []any{map[string]any{"type": "function", "function": map[string]any{"name": "Read"}}},
				"tool_names":    map[string]string{"Read": "file_ops:Read"},
				"provider":      map[string]any{"model": "m"},
				"disable_tools": []string{},
			})
		default:
			t.Errorf("lite run reached %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	})
	instance, err := NewServer(testReader(t), server.URL, []byte("key"))
	if err != nil {
		t.Fatal(err)
	}
	prepared, err := instance.PrepareRun(t.Context(), lookupStub())
	if err != nil {
		t.Fatalf("PrepareRun: %v", err)
	}
	for _, path := range seen {
		if path != "/internal/lite/profile" && path != "/internal/lite/context" {
			t.Fatalf("unexpected endpoint: %s", path)
		}
	}
	spec := prepared.Spec
	if spec.SandboxServiceSpec != nil {
		t.Fatal("lite run carries a sandbox spec")
	}
	if spec.FileServiceSpec == nil || spec.FileServiceSpec.UserID != "u1" {
		t.Fatalf("file service spec = %+v", spec.FileServiceSpec)
	}
	if spec.SystemPrompt != "prompt" || len(spec.Tools) != 1 {
		t.Fatalf("spec prompt=%q tools=%d", spec.SystemPrompt, len(spec.Tools))
	}
	if spec.Provider.Model != "m" {
		t.Fatalf("provider = %+v", spec.Provider)
	}
	if prepared.Credential.LLMAPIKey != "k" {
		t.Fatalf("credential = %+v", prepared.Credential)
	}
	var round serverapi.RunSpec
	if err := json.Unmarshal(spec.Raw, &round); err != nil {
		t.Fatalf("spec did not round-trip: %v", err)
	}
	if round.FileServiceSpec == nil {
		t.Fatal("file service binding was lost in the encoded spec")
	}
}

func TestPrepareRunRejectsForeignSession(t *testing.T) {
	instance, err := NewServer(testReader(t), "http://127.0.0.1:1", nil)
	if err != nil {
		t.Fatal(err)
	}
	lookup := lookupStub()
	lookup.UserID = "someone-else"
	if err := instance.ValidateSession(t.Context(), lookup); err == nil {
		t.Fatal("a foreign session was accepted")
	}
	if err := instance.ValidateSession(t.Context(), serverapi.Lookup{SessionID: "absent", UserID: "u1"}); err == nil {
		t.Fatal("a missing session was accepted")
	}
}

func TestProfileIsCachedAcrossRuns(t *testing.T) {
	var calls int
	server := stubServer(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/internal/lite/profile":
			calls++
			_ = json.NewEncoder(w).Encode(map[string]any{"provider": "openai", "model": "m", "api_key": "k"})
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{"system_prompt": "p", "provider": map[string]any{}})
		}
	})
	instance, err := NewServer(testReader(t), server.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	for range 3 {
		if _, err := instance.PrepareRun(t.Context(), lookupStub()); err != nil {
			t.Fatal(err)
		}
	}
	if calls != 1 {
		t.Fatalf("profile was resolved %d times, want 1", calls)
	}
}
