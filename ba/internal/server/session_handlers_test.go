package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/authtest"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/pack"
	_ "modernc.org/sqlite"
)

func sessionHandlerDB(t *testing.T) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	_, err = db.Exec(`
		CREATE TABLE scheduled_task_sessions(session_id TEXT PRIMARY KEY,task_id TEXT,context_json TEXT);
		CREATE TABLE sessions (
			id TEXT PRIMARY KEY, intent TEXT NOT NULL, status TEXT NOT NULL,
			created_at TEXT NOT NULL, updated_at TEXT NOT NULL, plan_summary TEXT,
			user_id TEXT, solution_id TEXT, solution_identity_json TEXT, biz_role_id TEXT,
			model TEXT, shared INTEGER, 			replay_state TEXT, is_pinned INTEGER, pinned_at TEXT,
			is_example INTEGER, memory_enabled INTEGER, is_persistent INTEGER,
			is_headless INTEGER, session_env TEXT, compaction_ratio REAL,
			workspace_id TEXT, workspace_path TEXT, disable_tools_json TEXT,
			ba_version TEXT, sandbox_version TEXT, chat_group_id TEXT, initiator TEXT,parent_session_id TEXT,subagent_name TEXT,subagent_create_request_id TEXT,subagent_isolation TEXT,subagent_readonly BOOLEAN NOT NULL DEFAULT FALSE,runtime_kind TEXT NOT NULL DEFAULT 'sandbox'
		);
	`)
	if err != nil {
		db.Close()
		t.Fatal(err)
	}
	_, err = db.Exec(`
		INSERT INTO sessions
		(id,intent,status,created_at,updated_at,user_id,shared,is_pinned,is_example,
		 memory_enabled,is_persistent,is_headless,disable_tools_json)
		VALUES
		 ('owned','owned title','completed','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z','u1',0,0,0,1,0,0,'[]'),
		 ('shared','shared title','completed','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z','u2',1,0,0,1,0,0,'[]'),
		 ('private','private title','completed','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z','u2',0,0,0,1,0,0,'[]');
	`)
	if err != nil {
		db.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func sessionHandlerAuth(t *testing.T, userID string) *auth.Client {
	t.Helper()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"user_id":"` + userID + `"}`))
	}))
	t.Cleanup(upstream.Close)
	client, err := authtest.NewClient(upstream.URL, upstream.Client())
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func decodeSessionHandlerJSON(t *testing.T, response *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var value map[string]any
	if err := json.Unmarshal(response.Body.Bytes(), &value); err != nil {
		t.Fatalf("invalid response %q: %v", response.Body.String(), err)
	}
	return value
}

func TestSessionHandlerListIsOwnerScoped(t *testing.T) {
	h := NewSessionHandler(sessionHandlerDB(t), sessionHandlerAuth(t, "u1"))
	response := httptest.NewRecorder()
	h.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/sessions", nil))
	if response.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
	value := decodeSessionHandlerJSON(t, response)
	if value["total"] != float64(1) {
		t.Fatalf("total=%v body=%s", value["total"], response.Body.String())
	}
	items, ok := value["items"].([]any)
	if !ok || len(items) != 1 || items[0].(map[string]any)["id"] != "owned" {
		t.Fatalf("items=%#v", value["items"])
	}
}

func TestSessionHandlerDetailUsesOwnerSharedACL(t *testing.T) {
	h := NewSessionHandler(sessionHandlerDB(t), sessionHandlerAuth(t, "u1"))
	shared := httptest.NewRecorder()
	h.ServeHTTP(shared, httptest.NewRequest(http.MethodGet, "/api/sessions/shared", nil))
	if shared.Code != http.StatusOK {
		t.Fatalf("shared status=%d body=%s", shared.Code, shared.Body.String())
	}
	if got := decodeSessionHandlerJSON(t, shared)["user_id"]; got != nil {
		t.Fatalf("shared owner leaked: %v", got)
	}
	private := httptest.NewRecorder()
	h.ServeHTTP(private, httptest.NewRequest(http.MethodGet, "/api/sessions/private", nil))
	if private.Code != http.StatusForbidden {
		t.Fatalf("private status=%d body=%s", private.Code, private.Body.String())
	}
}

func TestSessionHandlerRejectsMalformedSolutionSnapshot(t *testing.T) {
	db := sessionHandlerDB(t)
	if _, err := db.Exec(`UPDATE sessions SET solution_id='custom' WHERE id='owned'`); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	path := filepath.Join(root, "owned", ".blade", "session-solution")
	if err := os.MkdirAll(path, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(path, "solution.yaml"), []byte("id: [broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	h := NewSessionHandler(db, sessionHandlerAuth(t, "u1"), root)
	response := httptest.NewRecorder()
	h.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/sessions/owned", nil))
	if response.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
}

func TestSessionHandlerRejectsNonRegularSolutionSnapshot(t *testing.T) {
	root := t.TempDir()
	snapshotDir := filepath.Join(root, "owned", ".blade", "session-solution", "solution.yaml")
	if err := os.MkdirAll(snapshotDir, 0o755); err != nil {
		t.Fatal(err)
	}
	h := &SessionHandler{workspace: root}
	solutionID := "custom"
	_, err := h.readSolutionManifestWithError(context.Background(), "owned", sessions.Session{
		ID:         "owned",
		SolutionID: &solutionID,
	}, "u1")
	if err == nil {
		t.Fatal("directory snapshot was accepted")
	}
}

func TestSessionHandlerRejectsSymlinkedSolutionMetadataFiles(t *testing.T) {
	for _, name := range []string{"ui.json", filepath.Join("roles", "writer", "role.yaml")} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			snapshot := filepath.Join(root, "owned", ".blade", "session-solution")
			if err := os.MkdirAll(filepath.Join(snapshot, "roles", "writer"), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(snapshot, "solution.yaml"), []byte("id: custom\nroles: [writer]\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			target := filepath.Join(root, "outside.json")
			if err := os.WriteFile(target, []byte(`{"secret":"must-not-be-read"}`), 0o600); err != nil {
				t.Fatal(err)
			}
			link := filepath.Join(snapshot, name)
			if err := os.Symlink(target, link); err != nil {
				t.Skipf("symlinks unavailable: %v", err)
			}
			solutionID := "custom"
			h := &SessionHandler{workspace: root}
			_, err := h.readSolutionManifestWithError(context.Background(), "owned", sessions.Session{
				ID: "owned", SolutionID: &solutionID,
			}, "u1")
			if !errors.Is(err, errMetadataNotRegular) {
				t.Fatalf("error=%v, want errMetadataNotRegular", err)
			}
		})
	}
}

func TestSessionHandlerIgnoresUnrelatedSnapshotForPlainSession(t *testing.T) {
	root := t.TempDir()
	snapshotDir := filepath.Join(root, "owned", ".blade", "session-solution", "solution.yaml")
	if err := os.MkdirAll(snapshotDir, 0o755); err != nil {
		t.Fatal(err)
	}
	h := &SessionHandler{workspace: root}
	got, err := h.readSolutionManifestWithError(context.Background(), "owned", sessions.Session{ID: "owned"}, "u1")
	if err != nil || got != nil {
		t.Fatalf("plain session metadata=%#v err=%v", got, err)
	}
}

func TestSessionHandlerDoesNotMutateInjectedSolutionRoles(t *testing.T) {
	shared := map[string]any{
		"id": "custom",
		"roles": []map[string]any{
			{"id": "writer"},
			{"id": "reader"},
		},
	}
	h := &SessionHandler{solutionMetadataResolver: func(context.Context, sessions.Session) (map[string]any, error) {
		return shared, nil
	}, bizRoleWhitelistResolver: func(_ context.Context, userID, _ string) ([]string, error) {
		if userID == "restricted" {
			return []string{"writer"}, nil
		}
		return nil, nil
	}}
	solutionID := "custom"
	session := sessions.Session{ID: "owned", SolutionID: &solutionID}
	restricted, err := h.readSolutionManifestWithError(context.Background(), session.ID, session, "restricted")
	if err != nil {
		t.Fatal(err)
	}
	if roles := restricted.(map[string]any)["roles"].([]map[string]any); len(roles) != 1 || roles[0]["id"] != "writer" {
		t.Fatalf("restricted roles=%#v", roles)
	}
	unrestricted, err := h.readSolutionManifestWithError(context.Background(), session.ID, session, "unrestricted")
	if err != nil {
		t.Fatal(err)
	}
	roles := unrestricted.(map[string]any)["roles"].([]map[string]any)
	if len(roles) != 2 {
		t.Fatalf("injected roles were mutated: %#v", roles)
	}
}

func TestSessionHandlerRoleLayoutInheritsManifest(t *testing.T) {
	root := t.TempDir()
	roleDir := filepath.Join(root, "s", ".blade", "session-solution", "roles", "default")
	if err := os.MkdirAll(roleDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(roleDir, "role.yaml"), []byte("id: default\nname: Default\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	h := &SessionHandler{workspace: root}
	roles, err := h.readSolutionRoles("s", map[string]any{
		"layout_type": "solution-editor",
		"roles":       []any{"default"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(roles) != 1 || roles[0]["layout_type"] != "solution-editor" {
		t.Fatalf("roles=%#v", roles)
	}
}

func TestSessionHandlerRoleExplicitEmptyInitialMessageSuppressesManifest(t *testing.T) {
	root := t.TempDir()
	snapshot := filepath.Join(root, "s", ".blade", "session-solution")
	roleDir := filepath.Join(snapshot, "roles", "default")
	if err := os.MkdirAll(roleDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(snapshot, "solution.yaml"), []byte("id: custom\ninitial_message: fallback\nroles: [default]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(roleDir, "role.yaml"), []byte("id: default\ninitial_message: \"\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	h := &SessionHandler{workspace: root}
	solutionID := "custom"
	roleID := "default"
	projected, err := h.readSolutionManifestWithError(context.Background(), "s", sessions.Session{
		ID: "s", SolutionID: &solutionID, BizRoleID: &roleID,
	}, "u1")
	if err != nil {
		t.Fatal(err)
	}
	value, ok := projected.(map[string]any)
	if !ok {
		t.Fatalf("projected=%#v", projected)
	}
	if got, ok := value["initial_message"].(string); !ok || got != "" {
		t.Fatalf("selected initial_message=%#v, want explicit empty string", value["initial_message"])
	}
	roles, ok := value["roles"].([]map[string]any)
	if !ok || len(roles) != 1 {
		t.Fatalf("roles=%#v", value["roles"])
	}
	if got, ok := roles[0]["initial_message"].(string); !ok || got != "" {
		t.Fatalf("role initial_message=%#v, want explicit empty string", roles[0]["initial_message"])
	}
}

func TestSessionHandlerHandlesPreflightAndDoesNotShadowExtraPaths(t *testing.T) {
	h := NewSessionHandler(sessionHandlerDB(t), sessionHandlerAuth(t, "u1"))
	preflight := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodOptions, "/api/sessions", nil)
	request.Header.Set("Origin", "https://client.example.test")
	request.Header.Set("Access-Control-Request-Headers", "Authorization")
	h.ServeHTTP(preflight, request)
	if preflight.Code != http.StatusNoContent {
		t.Fatalf("preflight status=%d body=%s", preflight.Code, preflight.Body.String())
	}
	if preflight.Header().Get("Access-Control-Allow-Origin") != "https://client.example.test" ||
		!strings.Contains(preflight.Header().Get("Access-Control-Allow-Headers"), "Authorization") {
		t.Fatalf("preflight headers=%v", preflight.Header())
	}
	extra := httptest.NewRecorder()
	h.ServeHTTP(extra, httptest.NewRequest(http.MethodGet, "/api/sessions/owned/messages", nil))
	if extra.Code != http.StatusNotFound {
		t.Fatalf("extra path status=%d body=%s", extra.Code, extra.Body.String())
	}
}

func TestSessionHandlerValidatesListParameters(t *testing.T) {
	h := NewSessionHandler(sessionHandlerDB(t), sessionHandlerAuth(t, "u1"))
	response := httptest.NewRecorder()
	h.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/sessions?limit=0", nil))
	if response.Code != http.StatusUnprocessableEntity {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
	search := httptest.NewRecorder()
	h.ServeHTTP(search, httptest.NewRequest(http.MethodGet, "/api/sessions?q=title", nil))
	if search.Code != http.StatusOK {
		t.Fatalf("search status=%d body=%s", search.Code, search.Body.String())
	}
}

func TestSessionHandlerRepeatedQueryValuesUseLastValue(t *testing.T) {
	h := NewSessionHandler(sessionHandlerDB(t), sessionHandlerAuth(t, "u1"))
	request := httptest.NewRequest(
		http.MethodGet,
		"/api/sessions?limit=0&limit=1&offset=-1&offset=0",
		nil,
	)
	response := httptest.NewRecorder()
	h.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
	value := decodeSessionHandlerJSON(t, response)
	if value["limit"] != float64(1) || value["offset"] != float64(0) {
		t.Fatalf("pagination=%#v body=%s", value, response.Body.String())
	}
}

func TestSessionHandlerSearchQueryDecoding(t *testing.T) {
	h := NewSessionHandler(sessionHandlerDB(t), sessionHandlerAuth(t, "u1"))
	for _, c := range []struct {
		query  string
		search bool
	}{
		{"%71=title", true}, {"q=missing&q=title", true},
		{"q=title&q=", false}, {"q=%20%20", false}, {"%71=", false},
	} {
		t.Run(c.query, func(t *testing.T) {
			response := httptest.NewRecorder()
			h.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/sessions?"+c.query, nil))
			if response.Code != http.StatusOK {
				t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
			}
			value := decodeSessionHandlerJSON(t, response)
			_, searching := value["content_match_truncated"]
			if searching != c.search || value["total"] != float64(1) {
				t.Fatalf("query result=%#v", value)
			}
		})
	}
}

func TestSessionHandlerChatGroupPayloadAndLegacyQuery(t *testing.T) {
	db := sessionHandlerDB(t)
	if _, err := db.Exec(`UPDATE sessions SET chat_group_id='grp-1' WHERE id='owned'`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO sessions (id,intent,status,created_at,updated_at,user_id,chat_group_id,disable_tools_json) VALUES ('other','other title','completed','2026-01-03T00:00:00Z','2026-01-04T00:00:00Z','u1','grp-2','[]')`); err != nil {
		t.Fatal(err)
	}
	h := NewSessionHandler(db, sessionHandlerAuth(t, "u1"))

	unfiltered := httptest.NewRecorder()
	h.ServeHTTP(unfiltered, httptest.NewRequest(http.MethodGet, "/api/sessions", nil))
	if total := decodeSessionHandlerJSON(t, unfiltered)["total"]; total != float64(2) {
		t.Fatalf("unfiltered total=%v body=%s", total, unfiltered.Body.String())
	}

	response := httptest.NewRecorder()
	h.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/sessions?chat_group_id=grp-1", nil))
	if response.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
	value := decodeSessionHandlerJSON(t, response)
	if value["total"] != float64(1) {
		t.Fatalf("total=%v body=%s", value["total"], response.Body.String())
	}
	items, ok := value["items"].([]any)
	if !ok || len(items) != 1 {
		t.Fatalf("items=%#v", value["items"])
	}
	item := items[0].(map[string]any)
	if item["chat_group_id"] != "grp-1" {
		t.Fatalf("item=%#v", item)
	}
	if _, exists := item["chat_project_id"]; exists {
		t.Fatalf("legacy field still emitted: %#v", item)
	}

	legacy := httptest.NewRecorder()
	h.ServeHTTP(legacy, httptest.NewRequest(http.MethodGet, "/api/sessions?chat_project_id=grp-1", nil))
	if legacy.Code != http.StatusOK {
		t.Fatalf("legacy status=%d body=%s", legacy.Code, legacy.Body.String())
	}
	if total := decodeSessionHandlerJSON(t, legacy)["total"]; total != float64(2) {
		t.Fatalf("legacy total=%v body=%s", total, legacy.Body.String())
	}
}

func TestFormalSolutionIdentityNormalizesHubCoordinateSlashes(t *testing.T) {
	got, err := formalSolutionIdentity(" /org/name/ ")
	if err != nil {
		t.Fatal(err)
	}
	if want := `{"solution_id":"org/name","source_ref":{"name":"name","org":"org","source":"hub"}}`; got != want {
		t.Fatalf("identity=%q want %q", got, want)
	}
	if _, err := formalSolutionIdentity("/general_chat/"); err == nil {
		t.Fatal("slash-wrapped builtin unexpectedly accepted")
	}
}

func TestSessionDetailDoesNotProbeHistoryWriter(t *testing.T) {
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "owned", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(workspace, "owned", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	h := NewSessionHandler(sessionHandlerDB(t), sessionHandlerAuth(t, "u1"), workspace)
	read := func(id string) map[string]any {
		t.Helper()
		response := httptest.NewRecorder()
		h.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/sessions/"+id, nil))
		if response.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
		}
		return decodeSessionHandlerJSON(t, response)
	}
	if value, exists := read("shared")["history_busy"]; exists {
		t.Fatalf("missing history reported %v", value)
	}
	writer, err := sessions.OpenWriter(workspace, "owned", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	for range 2 {
		if value, exists := read("owned")["history_busy"]; exists {
			t.Fatalf("detail sampled held writer: %v", value)
		}
	}
	if _, err := writer.Append(context.Background(), sessions.Entry{Kind: "message", ID: "u1", Message: json.RawMessage(`{"role":"user","content":"hello"}`)}); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if value, exists := read("owned")["history_busy"]; exists {
		t.Fatalf("detail sampled idle writer: %v", value)
	}
	next, err := sessions.OpenWriter(workspace, "owned", nil)
	if err != nil {
		t.Fatalf("probe retained the lock: %v", err)
	}
	next.Close()
}

func TestSessionDetailProjectsOnlyTheLatestRootPlan(t *testing.T) {
	workspace := t.TempDir()
	root := filepath.Join(workspace, "owned")
	dir := filepath.Join(root, ".blade", "history")
	for _, p := range []string{dir, filepath.Join(root, "workspace")} {
		if err := os.MkdirAll(p, 0700); err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(dir, "session.jsonl")
	body := `{"kind":"plan_update","id":"first","data":{"plan_id":"p"}}
{"kind":"plan_update","id":"nested","parent_id":"first","loop_name":"subagent"}
`
	last := `{"kind":"plan_update","id":"latest","parent_id":"nested","data":{"plan_id":""}}`
	if err := os.WriteFile(path, []byte(body+last), 0600); err != nil {
		t.Fatal(err)
	}
	h := NewSessionHandler(sessionHandlerDB(t), sessionHandlerAuth(t, "u1"), workspace)
	read := func() map[string]any {
		t.Helper()
		response := httptest.NewRecorder()
		h.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/sessions/owned", nil))
		if response.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
		}
		return decodeSessionHandlerJSON(t, response)
	}
	data := read()
	p, _ := data["active_plan"].(map[string]any)
	if data["active_branch_tip"] != "nested" || p["plan_id"] != "p" {
		t.Fatalf("unterminated plan affected detail: %v", data)
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.WriteString("\n")
	closeErr := f.Close()
	if err != nil || closeErr != nil {
		t.Fatalf("complete latest row: %v, %v", err, closeErr)
	}
	data = read()
	plan, exists := data["active_plan"]
	if data["active_branch_tip"] != "latest" || !exists || plan != nil {
		t.Fatalf("invalid latest root plan did not supersede the previous plan: %v", data)
	}
}

func TestSessionHandlerLegacyTemplatePrefixAndResponse(t *testing.T) {
	db := sessionHandlerDB(t)
	if _, err := db.Exec(`UPDATE sessions SET solution_identity_json='{"solution_id":"general_chat","source_ref":{"name":"general_chat","source":"builtin"}}' WHERE id='owned'`); err != nil {
		t.Fatal(err)
	}
	h := NewSessionHandler(db, sessionHandlerAuth(t, "u1"))
	for _, tc := range []struct {
		query         string
		status, total int
	}{
		{"?template_id_prefix=default", 200, 1},
		{"?template_id_prefix=skill_editor", 200, 0},
		{"?template_id_prefix=", 200, 1},
		{"?template_id_prefix=default&solution_id=general_chat", 422, 0},
	} {
		response := httptest.NewRecorder()
		h.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/sessions"+tc.query, nil))
		if response.Code != tc.status {
			t.Fatalf("query=%s status=%d body=%s", tc.query, response.Code, response.Body.String())
		}
		if tc.status != 200 {
			continue
		}
		value := decodeSessionHandlerJSON(t, response)
		if value["total"] != float64(tc.total) {
			t.Fatalf("query=%s total=%v", tc.query, value["total"])
		}
		for _, item := range value["items"].([]any) {
			payload := item.(map[string]any)
			if field, exists := payload["template_id"]; !exists || field != nil {
				t.Fatalf("legacy response=%v", payload)
			}
		}
	}
}

func TestSessionHandlerPackGroupingOwnership(t *testing.T) {
	db := sessionHandlerDB(t)
	if _, err := db.Exec(`CREATE TABLE pack_route(user_id TEXT,pack TEXT,session_id TEXT,ready BOOLEAN);
		INSERT INTO pack_route VALUES ('u1','cases','owned',true),('u1','cases','owned',true),
		('u1','pending','owned',false),('u2','foreign','owned',true),('u2','foreign','shared',true)`); err != nil {
		t.Fatal(err)
	}
	h := NewSessionHandler(db, sessionHandlerAuth(t, "u1"), t.TempDir())
	h.packs = &pack.Store{DB: db}
	for _, path := range []string{"/api/sessions", "/api/sessions?q=owned", "/api/sessions/owned", "/api/sessions/shared"} {
		t.Run(path, func(t *testing.T) {
			response := httptest.NewRecorder()
			h.ServeHTTP(response, httptest.NewRequest(http.MethodGet, path, nil))
			if response.Code != http.StatusOK {
				t.Fatal(response.Code, response.Body)
			}
			value := decodeSessionHandlerJSON(t, response)
			if items, ok := value["items"].([]any); ok {
				if len(items) != 1 {
					t.Fatal(items)
				}
				value = items[0].(map[string]any)
			}
			want := any("cases")
			if path == "/api/sessions/shared" {
				want = nil
			}
			if value["pack"] != want {
				t.Fatalf("pack = %v, want %v", value["pack"], want)
			}
		})
	}
}

func TestOldPythonQuestionIsReadOnlyAndDoesNotLeaveSessionWaiting(t *testing.T) {
	root, _ := replayFile(t, `{"kind":"session_header","id":"s1"}
{"kind":"message","id":"u1","loop_name":"root","message":{"role":"user","content":"请继续"}}
{"kind":"message","id":"a1","parent_id":"u1","loop_name":"root","message":{"role":"assistant","tool_calls":[{"id":"q","function":{"name":"AskUserQuestion","arguments":"{}"}}]}}
{"kind":"message","id":"tool","parent_id":"a1","loop_name":"root","message":{"role":"tool","tool_call_id":"q","content":"{\"questions\":[{\"question\":\"是否继续？\"}]}"}}
{"kind":"run_timing","loop_name":"root","data":{"scope":"chat","status":"paused","duration_ms":33861}}
`)
	history, err := sessions.ReadRootMetadataAt(root, "s1")
	if err != nil || len(sessions.PendingQuestions(history)) != 0 {
		t.Fatalf("legacy question became pending: %v", err)
	}
	reader := &RunnerLogReader{Workspace: root, SessionID: "s1"}
	records, err := reader.Read(t.Context(), 0)
	if err != nil {
		t.Fatal(err)
	}
	turns := replayTurns(records)
	if len(turns) != 2 || len(turns[1].ToolCalls) != 1 || turns[1].ToolCalls[0].Status != "done" {
		t.Fatalf("legacy question projection=%v", turns)
	}
	db := sessionHandlerDB(t)
	if _, err := db.Exec(`UPDATE sessions SET id='s1', status='waiting_for_input' WHERE id='owned'`); err != nil {
		t.Fatal(err)
	}
	h := NewSessionHandler(db, sessionHandlerAuth(t, "u1"), root)
	for _, path := range []string{"/api/sessions/s1", "/api/sessions"} {
		response := httptest.NewRecorder()
		h.ServeHTTP(response, httptest.NewRequest(http.MethodGet, path, nil))
		if response.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", path, response.Code, response.Body)
		}
		item := decodeSessionHandlerJSON(t, response)
		if items, ok := item["items"].([]any); ok {
			item = items[0].(map[string]any)
		}
		if item["status"] != "completed" {
			t.Fatalf("%s kept a stale wait: %s", path, response.Body)
		}
	}
}

func TestSessionHandlerActivitySortBeforePagination(t *testing.T) {
	db := sessionHandlerDB(t)
	_, err := db.Exec(`
		INSERT INTO sessions (id,intent,status,created_at,updated_at,user_id,shared,is_pinned,is_headless,chat_group_id,disable_tools_json)
		VALUES
		  ('newest','newest','completed','2026-01-07T00:00:00Z','2026-01-07T00:00:00Z','u1',0,0,0,NULL,'[]'),
		  ('active-b','active b','completed','2026-01-02T00:00:00Z','2026-01-08T00:00:00Z','u1',0,0,0,'group','[]'),
		  ('active-a','active a','completed','2026-01-02T00:00:00Z','2026-01-08T00:00:00Z','u1',0,0,0,NULL,'[]');
	`)
	if err != nil {
		t.Fatal(err)
	}
	handler := NewSessionHandler(db, sessionHandlerAuth(t, "u1"))
	for _, tc := range []struct{ query, want string }{
		{"", "newest"},
		{"&sort=activity", "active-a"},
		{"&sort=activity&offset=1", "active-b"},
		{"&sort=activity&offset=2", "newest"},
	} {
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/sessions?limit=1"+tc.query, nil))
		if recorder.Code != http.StatusOK {
			t.Fatal(recorder.Code, recorder.Body.String())
		}
		items := decodeSessionHandlerJSON(t, recorder)["items"].([]any)
		if len(items) != 1 || items[0].(map[string]any)["id"] != tc.want {
			t.Fatalf("%s: want %s, got %v", tc.query, tc.want, items)
		}
	}
}
