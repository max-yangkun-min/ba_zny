package sessions

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/pycompat"

	_ "modernc.org/sqlite"
)

func fixture(t testing.TB) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	db.Exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY,intent TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,plan_summary TEXT,user_id TEXT,solution_id TEXT,solution_identity_json TEXT,biz_role_id TEXT,model TEXT,shared INTEGER,replay_state TEXT,is_pinned INTEGER,pinned_at TEXT,is_example INTEGER,memory_enabled INTEGER,is_persistent INTEGER,is_headless INTEGER,session_env TEXT,compaction_ratio REAL,workspace_id TEXT,workspace_path TEXT,disable_tools_json TEXT,ba_version TEXT,sandbox_version TEXT,chat_group_id TEXT,initiator TEXT,parent_session_id TEXT,subagent_name TEXT,subagent_create_request_id TEXT,subagent_isolation TEXT,subagent_readonly BOOLEAN NOT NULL DEFAULT FALSE,runtime_kind TEXT NOT NULL DEFAULT 'sandbox'); CREATE TABLE scheduled_task_sessions(session_id TEXT PRIMARY KEY,task_id TEXT,context_json TEXT); CREATE TABLE session_shares(token TEXT PRIMARY KEY,session_id TEXT,created_by TEXT,created_at TEXT,expires_at TEXT,revoked INTEGER); CREATE TABLE session_index_migrations(name TEXT PRIMARY KEY,version INTEGER,applied_at TEXT)`)
	db.Exec(`INSERT INTO sessions (id,intent,status,created_at,updated_at,plan_summary,user_id,solution_id,solution_identity_json,biz_role_id,model,shared,replay_state,is_pinned,pinned_at,is_example,memory_enabled,is_persistent,is_headless,session_env,compaction_ratio,workspace_id,workspace_path,disable_tools_json,ba_version,sandbox_version,chat_group_id,initiator) VALUES ('s1','one','completed','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z',NULL,'u1',NULL,'{"solution_id":"general_chat","source_ref":{"name":"general_chat","source":"builtin"}}',NULL,NULL,0,'{"x":1}',0,NULL,0,1,NULL,0,'{"A":"B"}',NULL,NULL,NULL,'["Read",2]','1','2',NULL,'sdk'),('s2','two','running','2026-01-03T00:00:00Z','2026-01-04T00:00:00Z',NULL,'u2',NULL,NULL,NULL,NULL,1,NULL,1,'2026-01-04T00:00:00Z',0,1,1,0,NULL,NULL,NULL,NULL,'[]','1','2','p','ui')`)
	db.Exec(`INSERT INTO session_shares VALUES ('tok','s1',NULL,'2026-01-01T00:00:00Z',NULL,0); INSERT INTO session_index_migrations VALUES ('m',2,'2026-01-01T00:00:00Z')`)
	return db
}

func TestReaderSQLiteQueries(t *testing.T) {
	db := fixture(t)
	defer db.Close()
	if _, err := db.Exec(`UPDATE sessions SET solution_identity_json='{"solution_id":"modern","source_ref":null}', solution_id=NULL WHERE id='s2'`); err != nil {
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
	if err != nil || len(rows) != 1 || rows[0].Initiator == nil || *rows[0].Initiator != "sdk" {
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
	modern := "modern"
	rows, err = r.List(ctx, ListOptions{SolutionID: &modern, LiveSessionIDs: []string{"s2"}})
	if err != nil || len(rows) != 1 || rows[0].ID != "s2" {
		t.Fatalf("modern filters=%v err=%v", rows, err)
	}
	defaultSolution := "general_chat"
	rows, err = r.List(ctx, ListOptions{SolutionID: &defaultSolution})
	if err != nil || len(rows) != 1 || rows[0].ID != "s1" {
		t.Fatalf("default compatibility=%v err=%v", rows, err)
	}
	if _, err := db.Exec(`UPDATE sessions SET solution_identity_json='{"solution_id":"skill_editor","source_ref":{"name":"skill_editor","source":"builtin"}}' WHERE id='s2'`); err != nil {
		t.Fatal(err)
	}
	skill := "skill_editor"
	rows, err = r.List(ctx, ListOptions{SolutionID: &skill})
	if err != nil || len(rows) != 1 || rows[0].ID != "s2" {
		t.Fatalf("skill editor compatibility=%v err=%v", rows, err)
	}
	rows, err = r.List(ctx, ListOptions{Console: true})
	if err != nil || len(rows) != 2 || rows[0].ID != "s2" {
		t.Fatalf("empty live console order=%v err=%v", rows, err)
	}
	if _, err := db.Exec(`UPDATE sessions SET solution_identity_json='{"solution_id":"Report"}' WHERE id='s2'`); err != nil {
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

func TestCreateShareMatchesPythonTokenAndExpirySemantics(t *testing.T) {
	db := fixture(t)
	defer db.Close()
	r := NewReader(db, SQLite)
	owner := "u1"
	token, err := r.CreateShare(context.Background(), "s1", &owner, 90*time.Second, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(token) != 43 || strings.ContainsAny(token, "+/=") {
		t.Fatalf("token=%q is not token_urlsafe(32)", token)
	}
	share, err := r.GetShare(context.Background(), token)
	if err != nil || share == nil || share.CreatedBy == nil || *share.CreatedBy != owner || share.ExpiresAt == nil {
		t.Fatalf("share=%+v err=%v", share, err)
	}
	if delta := share.ExpiresAt.Sub(share.CreatedAt); delta != 90*time.Second {
		t.Fatalf("expiry delta=%s", delta)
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

func TestUpsertExtraInfoReplacesTaskIndexAtomically(t *testing.T) {
	db := fixture(t)
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE session_extra_info (session_id TEXT PRIMARY KEY,extra_json TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL); CREATE TABLE session_extra_task_index (task_id TEXT NOT NULL,session_id TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(task_id,session_id))`); err != nil {
		t.Fatal(err)
	}
	r := NewReader(db, SQLite)
	ctx := context.Background()
	first, err := r.UpsertExtraInfo(ctx, "s1", json.RawMessage(`{"counter":9007199254740993,"tasks":[{"task_id":" old "},{"task_id":42}]}`))
	if err != nil {
		t.Fatal(err)
	}
	if got, want := string(first.Extra), `{"counter":9007199254740993,"tasks":[{"task_id":" old "},{"task_id":42}]}`; got != want {
		t.Fatalf("extra=%s want=%s", got, want)
	}
	rows, err := r.FindExtraInfoByTaskID(ctx, "old")
	if err != nil || len(rows) != 1 || rows[0].SessionID != "s1" {
		t.Fatalf("old task rows=%v err=%v", rows, err)
	}
	rows, err = r.FindExtraInfoByTaskID(ctx, "42")
	if err != nil || len(rows) != 1 {
		t.Fatalf("numeric task rows=%v err=%v", rows, err)
	}
	second, err := r.UpsertExtraInfo(ctx, "s1", json.RawMessage(`{"tasks":[{"task_id":"new"},{"task_id":"new"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	if !second.CreatedAt.Equal(first.CreatedAt) || second.UpdatedAt.Before(first.UpdatedAt) {
		t.Fatalf("timestamps first=%v second=%v", first, second)
	}
	if rows, _ := r.FindExtraInfoByTaskID(ctx, "old"); len(rows) != 0 {
		t.Fatalf("stale task index retained: %v", rows)
	}
	rows, err = r.FindExtraInfoByTaskID(ctx, "new")
	if err != nil || len(rows) != 1 || !reflect.DeepEqual(rows[0].Extra, second.Extra) {
		t.Fatalf("new task rows=%v err=%v", rows, err)
	}
}

func TestUpsertExtraInfoRejectsNonObject(t *testing.T) {
	db := fixture(t)
	defer db.Close()
	for _, raw := range []string{"null", "[]", `{"extra":null}`} {
		if _, err := NewReader(db, SQLite).UpsertExtraInfo(context.Background(), "s1", json.RawMessage(raw)); err == nil {
			t.Fatalf("accepted %s", raw)
		}
	}
}

func TestExtractTaskIDsMatchesPythonFalseyValues(t *testing.T) {
	value, err := decodeJSONObject([]byte(`{
		"false": {"task_id": false},
		"zero": {"task_id": 0},
		"zero_float": {"task_id": 0.0},
		"empty": {"task_id": ""},
		"nil": {"task_id": null},
		"true": {"task_id": true},
		"one": {"task_id": 1},
		"nested": {"items": [{"task_id": "  x  "}]}
	}`))
	if err != nil {
		t.Fatal(err)
	}
	got := extractTaskIDs(value)
	want := []string{"1", "True", "x"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("extractTaskIDs=%v want=%v", got, want)
	}
}

func TestPythonNumberStringMatchesFloatSpelling(t *testing.T) {
	tests := []struct {
		input string
		want  string
	}{
		{input: "1e15", want: "1000000000000000.0"},
		{input: "1e16", want: "1e+16"},
		{input: "1e-5", want: "1e-05"},
		{input: "1e-4", want: "0.0001"},
		{input: "1.0", want: "1.0"},
		{input: "-0.0", want: "-0.0"},
		{input: "1e-400", want: "0.0"},
		{input: "1e4000", want: "inf"},
	}
	for _, test := range tests {
		t.Run(test.input, func(t *testing.T) {
			got := pycompat.NumberStr(test.input)
			if got != test.want {
				t.Fatalf("pythonNumberString(%q)=%q want %q", test.input, got, test.want)
			}
		})
	}
}

func TestGetExtraInfoTreatsNonObjectJSONAsEmptyObject(t *testing.T) {
	db := fixture(t)
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE session_extra_info (session_id TEXT PRIMARY KEY,extra_json TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL); INSERT INTO session_extra_info VALUES ('s1','[1,2]','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z')`); err != nil {
		t.Fatal(err)
	}
	info, err := NewReader(db, SQLite).GetExtraInfo(context.Background(), "s1")
	if err != nil {
		t.Fatal(err)
	}
	if info == nil || string(info.Extra) != `{}` {
		t.Fatalf("info=%+v", info)
	}
}

func TestScheduledSessionIsTaskOwnedAndExcludedFromList(t *testing.T) {
	db := fixture(t)
	defer db.Close()
	reader := NewReader(db, SQLite)
	_, err := db.Exec(`INSERT INTO scheduled_task_sessions(session_id,task_id,context_json) VALUES('s1','task-report','{}')`)
	if err != nil {
		t.Fatal(err)
	}
	user := "u1"
	items, err := reader.List(context.Background(), ListOptions{UserID: &user})
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range items {
		if item.ID == "s1" {
			t.Fatal("task execution leaked into ordinary list")
		}
	}
	task, err := reader.ScheduledTaskID(context.Background(), "s1")
	if err != nil || task != "task-report" {
		t.Fatalf("task=%q err=%v", task, err)
	}
	result, err := reader.Search(context.Background(), t.TempDir(), user, "one", 10)
	if err != nil || len(result.Items) != 0 {
		t.Fatalf("global search result=%+v err=%v", result, err)
	}
}

func TestLegacyTemplatePrefixFiltersListCountAndSearch(t *testing.T) {
	db := fixture(t)
	defer db.Close()
	_, err := db.Exec(`UPDATE sessions SET user_id='u1', solution_identity_json='{"solution_id":"skill_editor","source_ref":{"name":"skill_editor","source":"builtin"}}' WHERE id='s2';
		CREATE TABLE session_search_documents (session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,body TEXT NOT NULL,history_signature TEXT NOT NULL,indexed_at TEXT NOT NULL);
		INSERT INTO session_search_documents SELECT id,user_id,'往年归档','missing','ready' FROM sessions`)
	if err != nil {
		t.Fatal(err)
	}
	reader := NewReader(db, SQLite)
	viewer := "u1"
	for _, tc := range []struct{ prefix, want string }{{"default", "s1"}, {"skill_", "s2"}, {"skill%", ""}, {"ship_attack", ""}} {
		t.Run(tc.prefix, func(t *testing.T) {
			opts := ListOptions{ViewerUserID: &viewer, LegacyTemplatePrefix: &tc.prefix, Limit: 1}
			rows, err := reader.List(context.Background(), opts)
			if err != nil {
				t.Fatal(err)
			}
			count, err := reader.Count(context.Background(), opts)
			if err != nil {
				t.Fatal(err)
			}
			search, err := reader.SearchList(context.Background(), "归", opts)
			if err != nil {
				t.Fatal(err)
			}
			wantCount := 0
			if tc.want != "" {
				wantCount = 1
			}
			if count != wantCount || len(rows) != wantCount || search.Total != wantCount || len(search.Hits) != wantCount {
				t.Fatalf("rows=%v count=%d search=%+v", rows, count, search)
			}
			if wantCount == 1 && (rows[0].ID != tc.want || search.Hits[0].Session.ID != tc.want || search.Indexing) {
				t.Fatalf("list id=%s search=%+v want=%s", rows[0].ID, search, tc.want)
			}
			opts.Offset = 1
			page, err := reader.List(context.Background(), opts)
			if err != nil || len(page) != 0 {
				t.Fatalf("offset page=%v err=%v", page, err)
			}
		})
	}
	other := "u2"
	prefix := "default"
	count, err := reader.Count(context.Background(), ListOptions{ViewerUserID: &other, LegacyTemplatePrefix: &prefix})
	if err != nil || count != 0 {
		t.Fatalf("other viewer count=%d err=%v", count, err)
	}
}
