package sessions

import (
	"context"
	"database/sql"
	"strings"
	"testing"

	_ "modernc.org/sqlite"
)

func visibilityDB(t *testing.T, schema string) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(schema); err != nil {
		db.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func TestAppDevPreviewUsesSessionScopeWhenBoardLinkTableIsMissing(t *testing.T) {
	db := visibilityDB(t, `
		CREATE TABLE app_dev_port_lease (
			host_id TEXT NOT NULL, scope_kind TEXT NOT NULL, scope_id TEXT NOT NULL,
			runtime_user_id TEXT NOT NULL, host_port INTEGER NOT NULL,
			preview_path TEXT, updated_at TEXT NOT NULL
		);
		INSERT INTO app_dev_port_lease
			(host_id, scope_kind, scope_id, runtime_user_id, host_port, preview_path, updated_at)
		VALUES ('box-host', 'session', 'session-1', 'user-1', 8123, '/preview', '2026-01-01T00:00:00Z');
	`)
	t.Setenv("BLADE_AGENT_HOST_ID", "box-host")
	t.Setenv("BLADE_APP_DOMAIN", "https://apps.example.test")

	got, err := NewReader(db, SQLite).AppDevPreview(context.Background(), "session-1", "user-1")
	if err != nil {
		t.Fatal(err)
	}
	if want := "https://8123-session-1-test.apps.example.test/preview"; got != want {
		t.Fatalf("preview=%q want %q", got, want)
	}
}

func TestAppDevPreviewPrefersProjectScope(t *testing.T) {
	db := visibilityDB(t, `
		CREATE TABLE agent_board_session (project_id INTEGER, session_id TEXT);
		INSERT INTO agent_board_session VALUES (42, 'session-1');
		CREATE TABLE app_dev_port_lease (
			host_id TEXT NOT NULL, scope_kind TEXT NOT NULL, scope_id TEXT NOT NULL,
			runtime_user_id TEXT NOT NULL, host_port INTEGER NOT NULL,
			preview_path TEXT, updated_at TEXT NOT NULL
		);
		INSERT INTO app_dev_port_lease VALUES
			('host', 'session', 'session-1', 'user-1', 8001, '/stale', '2026-01-02T00:00:00Z'),
			('host', 'project', '42', 'user-1', 8002, '/current', '2026-01-01T00:00:00Z');
	`)
	t.Setenv("BLADE_AGENT_HOST_ID", "host")
	t.Setenv("BLADE_APP_DOMAIN", "app.example.test")

	got, err := NewReader(db, SQLite).AppDevPreview(context.Background(), "session-1", "user-1")
	if err != nil {
		t.Fatal(err)
	}
	if want := "http://8002-session-1-test.app.example.test/current"; got != want {
		t.Fatalf("preview=%q want %q", got, want)
	}
}

func TestProjectWorkspaceFallsBackToDurableTaskRun(t *testing.T) {
	db := visibilityDB(t, `
		CREATE TABLE sessions (id TEXT PRIMARY KEY);
		INSERT INTO sessions VALUES ('historical-session'),('replacement-session');
		CREATE TABLE agent_board_task (id INTEGER PRIMARY KEY, session_id TEXT, execution_json TEXT);
		CREATE TABLE agent_board_session (project_id INTEGER, session_id TEXT, board_task_id INTEGER);
		CREATE TABLE agent_board_task_run (
			id INTEGER PRIMARY KEY, task_id INTEGER, generation INTEGER,
			session_id TEXT, execution_json TEXT
		);
		INSERT INTO agent_board_session VALUES (7, 'historical-session', 9);
		INSERT INTO agent_board_task VALUES (9, 'replacement-session', '{}');
		INSERT INTO agent_board_task_run VALUES
			(12, 9, 1, 'replacement-session', '{"workspace_path":"/workspaces/historical"}');
	`)

	reader := NewReader(db, SQLite)
	got, err := reader.ProjectWorkspace(context.Background(), "historical-session")
	if err != nil {
		t.Fatal(err)
	}
	if got != "/workspaces/historical" {
		t.Fatalf("workspace=%q", got)
	}
	page, err := reader.ProjectWorkspaces(context.Background(), []string{"historical-session", "replacement-session"})
	if err != nil || page["historical-session"] != got {
		t.Fatalf("list workspaces=%v, detail=%q, err=%v", page, got, err)
	}
}

func TestProjectWorkspacePrefersSessionRunOverReplacementTaskRun(t *testing.T) {
	db := visibilityDB(t, `
		CREATE TABLE sessions (id TEXT PRIMARY KEY);
		INSERT INTO sessions VALUES ('historical-session'),('replacement-session');
		CREATE TABLE agent_board_task (id INTEGER PRIMARY KEY, session_id TEXT, execution_json TEXT);
		CREATE TABLE agent_board_session (project_id INTEGER, session_id TEXT, board_task_id INTEGER);
		CREATE TABLE agent_board_task_run (
			id INTEGER PRIMARY KEY, task_id INTEGER, generation INTEGER,
			session_id TEXT, execution_json TEXT
		);
		INSERT INTO agent_board_session VALUES (7, 'historical-session', 9);
		INSERT INTO agent_board_task VALUES (9, 'replacement-session', '{"workspace_path":"/workspaces/replacement"}');
		INSERT INTO agent_board_task_run VALUES
			(12, 9, 1, 'historical-session', '{"workspace_path":"/workspaces/historical"}'),
			(13, 9, 2, 'replacement-session', '{"workspace_path":"/workspaces/replacement"}');
	`)
	reader := NewReader(db, SQLite)
	got, err := reader.ProjectWorkspace(context.Background(), "historical-session")
	if err != nil {
		t.Fatal(err)
	}
	if got != "/workspaces/historical" {
		t.Fatalf("workspace=%q", got)
	}
	page, err := reader.ProjectWorkspaces(context.Background(), []string{"historical-session", "replacement-session"})
	if err != nil || page["historical-session"] != got {
		t.Fatalf("list workspaces=%v, detail=%q, err=%v", page, got, err)
	}
}

func TestWorkspaceLookupsExposeExecutionAndProjectRootsSeparately(t *testing.T) {
	db := visibilityDB(t, `
		CREATE TABLE agent_board_project (id INTEGER PRIMARY KEY, workspace_path TEXT);
		CREATE TABLE agent_board_session (project_id INTEGER, session_id TEXT);
		CREATE TABLE agent_board_task (id INTEGER PRIMARY KEY, session_id TEXT, execution_json TEXT);
		CREATE TABLE agent_board_task_run (
			id INTEGER PRIMARY KEY, task_id INTEGER, generation INTEGER,
			session_id TEXT, execution_json TEXT
		);
		INSERT INTO agent_board_project VALUES (7, '/projects/7');
		INSERT INTO agent_board_session VALUES (7, 's1');
		INSERT INTO agent_board_task VALUES (9, 's1', '{"workspace_path":"/workspaces/current"}');
	`)
	r := NewReader(db, SQLite)
	execution, err := r.ExecutionWorkspace(context.Background(), "s1")
	if err != nil || execution != "/workspaces/current" {
		t.Fatalf("execution=%q err=%v", execution, err)
	}
	project, err := r.ProjectRootWorkspace(context.Background(), "s1")
	if err != nil || project != "/projects/7" {
		t.Fatalf("project=%q err=%v", project, err)
	}
}

func TestReadableAllowsProjectOwnerWithoutMemberBackfill(t *testing.T) {
	db := fixture(t)
	defer db.Close()
	if _, err := db.Exec(`
		UPDATE sessions SET user_id='agent-user' WHERE id='s1';
		CREATE TABLE agent_board_project (id INTEGER PRIMARY KEY, user_id TEXT, workspace_path TEXT);
		CREATE TABLE agent_board_session (project_id INTEGER, session_id TEXT);
		INSERT INTO agent_board_project VALUES (3, 'project-owner', '/projects/3');
		INSERT INTO agent_board_session VALUES (3, 's1');
	`); err != nil {
		t.Fatal(err)
	}
	r := NewReader(db, SQLite)
	allowed, err := r.Readable(context.Background(), "s1", "project-owner")
	if err != nil || !allowed {
		t.Fatalf("project owner allowed=%v err=%v", allowed, err)
	}
	denied, err := r.Readable(context.Background(), "s1", "unrelated-user")
	if err != nil {
		t.Fatal(err)
	}
	if denied {
		t.Fatal("unrelated user unexpectedly allowed")
	}
}

func TestBizRoleWhitelistEmptyRowsRestoreDefaultAll(t *testing.T) {
	db := visibilityDB(t, `
		CREATE TABLE user_biz_role_whitelist (
			user_id TEXT NOT NULL, solution_id TEXT NOT NULL,
			biz_role_id TEXT NOT NULL
		);
	`)
	r := NewReader(db, SQLite)
	allowed, err := r.BizRoleWhitelist(context.Background(), "user-1", "solution-1")
	if err != nil {
		t.Fatal(err)
	}
	if allowed != nil {
		t.Fatalf("empty whitelist=%#v, want nil default-all marker", allowed)
	}
	if _, err := db.Exec(`INSERT INTO user_biz_role_whitelist VALUES ('user-1', 'solution-1', 'role-a')`); err != nil {
		t.Fatal(err)
	}
	allowed, err = r.BizRoleWhitelist(context.Background(), "user-1", "solution-1")
	if err != nil || len(allowed) != 1 || allowed[0] != "role-a" {
		t.Fatalf("configured whitelist=%#v err=%v", allowed, err)
	}
}

func TestCanonicalJSONMarshalPreservesActualAndLiteralLineSeparators(t *testing.T) {
	value := map[string]any{
		"actual":  "before\u2028after",
		"literal": `before\u2028after`,
		"html":    "<>& 中文",
	}
	encoded, err := CanonicalJSONMarshal(value)
	if err != nil {
		t.Fatal(err)
	}
	text := string(encoded)
	if strings.Contains(text, `\u003c`) || strings.Contains(text, `\u003e`) || strings.Contains(text, `\u0026`) {
		t.Fatalf("HTML characters were escaped: %q", text)
	}
	if !strings.Contains(text, "before\u2028after") {
		t.Fatalf("actual line separator was not restored: %q", text)
	}
	if !strings.Contains(text, `before\\u2028after`) {
		t.Fatalf("literal escape was changed: %q", text)
	}
}
