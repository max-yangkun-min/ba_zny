package sessions

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"testing"

	_ "modernc.org/sqlite"
)

func fixture(t *testing.T) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	db.Exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY,intent TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,plan_summary TEXT,user_id TEXT,solution_id TEXT,solution_identity_json TEXT,biz_role_id TEXT,template_id TEXT,model TEXT,shared INTEGER,primary_skill_id TEXT,bound_skill_id TEXT,replay_state TEXT,is_pinned INTEGER,pinned_at TEXT,is_example INTEGER,memory_enabled INTEGER,is_persistent INTEGER,is_headless INTEGER,session_env TEXT,compaction_ratio REAL,workspace_id TEXT,workspace_path TEXT,disable_tools_json TEXT,ba_version TEXT,sandbox_version TEXT,chat_project_id TEXT); CREATE TABLE session_shares(token TEXT PRIMARY KEY,session_id TEXT,created_by TEXT,created_at TEXT,expires_at TEXT,revoked INTEGER); CREATE TABLE session_index_migrations(name TEXT PRIMARY KEY,version INTEGER,applied_at TEXT)`)
	db.Exec(`INSERT INTO sessions VALUES ('s1','one','completed','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z',NULL,'u1',NULL,NULL,NULL,NULL,NULL,0,NULL,NULL,'{"x":1}',0,NULL,0,1,NULL,0,'{"A":"B"}',NULL,NULL,NULL,'["Read",2]','1','2',NULL),('s2','two','running','2026-01-03T00:00:00Z','2026-01-04T00:00:00Z',NULL,'u2',NULL,NULL,NULL,NULL,NULL,1,NULL,NULL,NULL,1,'2026-01-04T00:00:00Z',0,1,1,0,NULL,NULL,NULL,NULL,'[]','1','2','p')`)
	db.Exec(`INSERT INTO session_shares VALUES ('tok','s1',NULL,'2026-01-01T00:00:00Z',NULL,0); INSERT INTO session_index_migrations VALUES ('m',2,'2026-01-01T00:00:00Z')`)
	return db
}

func TestReaderSQLiteQueries(t *testing.T) {
	db := fixture(t)
	defer db.Close()
	if _, err := db.Exec(`UPDATE sessions SET template_id='ship_attack', solution_identity_json='{"solution_id":"modern","source_ref":null}', solution_id=NULL WHERE id='s2'`); err != nil {
		t.Fatal(err)
	}
	r := NewReader(db, SQLite)
	ctx := context.Background()
	x, err := r.Get(ctx, "s1")
	if err != nil || x == nil || string(x.ReplayState) != `{"x":1}` || len(x.DisableTools) != 2 {
		t.Fatalf("get=%+v err=%v", x, err)
	}
	u := "u1"
	rows, err := r.List(ctx, ListOptions{UserID: &u, Limit: 10})
	if err != nil || len(rows) != 1 {
		t.Fatalf("list=%v err=%v", rows, err)
	}
	n, err := r.Count(ctx, ListOptions{UserID: &u})
	if err != nil || n != 1 {
		t.Fatalf("count=%d err=%v", n, err)
	}
	share, err := r.GetShare(ctx, "tok")
	if err != nil || share == nil || share.CreatedBy != nil {
		t.Fatalf("share=%+v err=%v", share, err)
	}
	m, err := r.Migration(ctx, "m")
	if err != nil || m.Version != 2 {
		t.Fatalf("migration=%+v err=%v", m, err)
	}
	if err := r.RequireMigration(ctx, "m", 1); !errors.Is(err, ErrWorkspaceVersionTooNew) {
		t.Fatalf("version err=%v", err)
	}
	template := "ship_attack"
	modern := "modern"
	rows, err = r.List(ctx, ListOptions{TemplatePrefix: &template, SolutionID: &modern, LiveSessionIDs: []string{"s2"}})
	if err != nil || len(rows) != 1 || rows[0].ID != "s2" {
		t.Fatalf("modern filters=%v err=%v", rows, err)
	}
	defaultTemplate := "default"
	rows, err = r.List(ctx, ListOptions{TemplatePrefix: &defaultTemplate})
	if err != nil || len(rows) != 1 || rows[0].ID != "s1" {
		t.Fatalf("default compatibility=%v err=%v", rows, err)
	}
	trimmed := "  default  "
	rows, err = r.List(ctx, ListOptions{TemplatePrefix: &trimmed})
	if err != nil || len(rows) != 1 || rows[0].ID != "s1" {
		t.Fatalf("trimmed default=%v err=%v", rows, err)
	}
	empty := "   "
	rows, err = r.List(ctx, ListOptions{TemplatePrefix: &empty})
	if err != nil || len(rows) != 2 {
		t.Fatalf("blank prefix=%v err=%v", rows, err)
	}
	if _, err := db.Exec(`UPDATE sessions SET template_id=NULL, solution_identity_json='{"solution_id":"skill_editor","source_ref":{"name":"skill_editor","source":"builtin"}}' WHERE id='s2'`); err != nil {
		t.Fatal(err)
	}
	skill := "skill_editor"
	rows, err = r.List(ctx, ListOptions{TemplatePrefix: &skill})
	if err != nil || len(rows) != 1 || rows[0].ID != "s2" {
		t.Fatalf("skill editor compatibility=%v err=%v", rows, err)
	}
	rows, err = r.List(ctx, ListOptions{Console: true})
	if err != nil || len(rows) != 2 || rows[0].ID != "s2" {
		t.Fatalf("empty live console order=%v err=%v", rows, err)
	}
	if _, err := db.Exec(`UPDATE sessions SET template_id=NULL, solution_identity_json='{"solution_id":"Report"}' WHERE id='s2'`); err != nil {
		t.Fatal(err)
	}
	lower := "report"
	rows, err = r.List(ctx, ListOptions{SolutionID: &lower})
	if err != nil || len(rows) != 0 {
		t.Fatalf("case-sensitive solution filter=%v err=%v", rows, err)
	}
	if _, err := db.Exec(`UPDATE sessions SET status='completed' WHERE id='s2'`); err != nil {
		t.Fatal(err)
	}
	rows, err = r.List(ctx, ListOptions{Console: true, LiveSessionIDs: []string{"s2"}})
	if err != nil || len(rows) != 2 || rows[0].ID != "s2" {
		t.Fatalf("completed live ordering=%v err=%v", rows, err)
	}
}

func TestSolutionPrefixUsesPythonJSONAndEscapesLikeWildcards(t *testing.T) {
	got := solutionPrefix(`r&d_%`)
	want := `{"solution\_id":"r&d\_\%",`
	if got != want {
		t.Fatalf("prefix=%q want=%q", got, want)
	}
}

func TestSolutionPrefixPreservesLineSeparators(t *testing.T) {
	got := solutionPrefix("r\u2028d\u2029")
	if strings.Contains(got, `\u2028`) || strings.Contains(got, `\u2029`) {
		t.Fatalf("escaped line separator in %q", got)
	}
}

func TestSolutionPrefixPreservesLiteralEscapedSeparators(t *testing.T) {
	got := solutionPrefix(`r\u2028d`)
	if strings.Contains(got, "\u2028") || !strings.Contains(got, "u2028") {
		t.Fatalf("literal escape changed in %q", got)
	}
}

func TestGetExtraInfoPreservesLargeIntegers(t *testing.T) {
	db := fixture(t)
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE session_extra_info (session_id TEXT PRIMARY KEY,extra_json TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL); INSERT INTO session_extra_info VALUES ('s1','{"counter":9007199254740993}','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z')`); err != nil {
		t.Fatal(err)
	}
	x, err := NewReader(db, SQLite).GetExtraInfo(context.Background(), "s1")
	if err != nil {
		t.Fatal(err)
	}
	if got, want := string(x.Extra), `{"counter":9007199254740993}`; got != want {
		t.Fatalf("extra=%s want=%s", got, want)
	}
}
