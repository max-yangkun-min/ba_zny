package server

import (
	"context"
	"database/sql"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/authtest"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	_ "modernc.org/sqlite"
)

func TestSearchHandlerQueryLength(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE sessions (
id, intent, status, created_at, updated_at, plan_summary, user_id, solution_id,
solution_identity_json, biz_role_id, model, shared, replay_state, is_pinned,
pinned_at, is_example, memory_enabled, is_persistent, is_headless, session_env,
compaction_ratio, workspace_id, workspace_path, disable_tools_json, ba_version,
sandbox_version, chat_group_id, initiator, parent_session_id, subagent_name,
subagent_create_request_id, subagent_isolation, subagent_readonly, runtime_kind
)`); err != nil {
		t.Fatal(err)
	}
	handler := NewSearchHandler(db, nil, t.TempDir())
	for _, tc := range []struct {
		query string
		want  int
	}{
		{"黄", http.StatusOK},
		{"a", http.StatusOK},
		{strings.Repeat("黄", 200), http.StatusOK},
		{strings.Repeat("黄", 201), http.StatusUnprocessableEntity},
		{" ", http.StatusUnprocessableEntity},
	} {
		req := httptest.NewRequest(http.MethodGet, "/api/search?q="+url.QueryEscape(tc.query), nil)
		req = req.WithContext(auth.WithUserIdentityForTest(req.Context(), "u1", ""))
		res := httptest.NewRecorder()
		handler.ServeHTTP(res, req)
		if res.Code != tc.want {
			t.Errorf("search %q: status=%d body=%s, want %d", tc.query, res.Code, res.Body, tc.want)
		}
	}
}

func TestSearchHandlerPreservesAuthenticationFailureDetail(t *testing.T) {
	const detail = "license invalid"
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"detail":"` + detail + `"}`))
	}))
	defer upstream.Close()

	client, err := authtest.NewClient(upstream.URL, upstream.Client())
	if err != nil {
		t.Fatal(err)
	}
	handler := NewSearchHandler(nil, client, "")
	request := httptest.NewRequest(http.MethodGet, "/api/search?q=budget", nil)
	response := httptest.NewRecorder()

	handler.ServeHTTP(response, request)

	if response.Code != http.StatusForbidden {
		t.Fatalf("status=%d body=%q", response.Code, response.Body.String())
	}
	if !strings.Contains(response.Body.String(), `"detail":"`+detail+`"`) {
		t.Fatalf("authentication detail was lost: %q", response.Body.String())
	}
}

func TestSearchSessionPayloadIncludesUserSandboxPorts(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE sandbox_port_pool (host_id TEXT NOT NULL,host_port INTEGER NOT NULL,user_id TEXT,PRIMARY KEY(host_id,host_port));`); err != nil {
		t.Fatal(err)
	}
	t.Setenv("BLADE_AGENT_HOST_ID", "host-a")
	if _, err := db.Exec(`INSERT INTO sandbox_port_pool VALUES ('host-a',21000,'u1'),('host-a',21001,'u1'),('host-b',22000,'u1')`); err != nil {
		t.Fatal(err)
	}
	reader := sessions.NewReader(db, sessions.SQLite)
	handler := NewSearchHandlerWithReader(reader, nil, "")
	userID := "u1"
	payload := handler.searchSessionPayload(context.Background(), sessions.Session{ID: "s1", UserID: &userID})
	ports, ok := payload["ports"].([]map[string]int)
	if !ok {
		t.Fatalf("ports=%#v, want serialized port mappings", payload["ports"])
	}
	want := []map[string]int{{"container_port": 21000, "host_port": 21000}, {"container_port": 21001, "host_port": 21001}}
	if !reflect.DeepEqual(ports, want) {
		t.Fatalf("ports=%v want=%v", ports, want)
	}
}
