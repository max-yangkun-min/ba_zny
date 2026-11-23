package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/agentboard"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	_ "modernc.org/sqlite"
)

// agentBoardReadFixture is the smallest schema the read routes touch. The
// column set matches the Alembic chain: project columns come from the initial
// host_side_tables migration plus the later renames and additions.
func agentBoardReadFixture(t *testing.T, statements string) *agentboard.Store {
	t.Helper()
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	seedAgentBoardReads(t, database, statements)
	return agentboard.NewStore(database, false)
}

func seedAgentBoardReads(t *testing.T, database *sql.DB, statements string) {
	t.Helper()
	database.SetMaxOpenConns(1)
	t.Cleanup(func() { database.Close() })
	if _, err := database.Exec(`
		CREATE TEMP TABLE agent_board_project(
			id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL,
			description TEXT NOT NULL DEFAULT '', workspace_path TEXT NOT NULL DEFAULT '',
			create_mode TEXT NOT NULL DEFAULT 'blank', status TEXT NOT NULL DEFAULT 'pending',
			created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
			owner_session_id TEXT);
		CREATE TEMP TABLE agent_board_project_member(
			id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL, user_id TEXT NOT NULL,
			role TEXT NOT NULL DEFAULT 'member', is_favorite BOOLEAN NOT NULL DEFAULT FALSE,
			added_by TEXT, added_at TEXT NOT NULL);
		CREATE TEMP TABLE agent_board_session(
			id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL, session_id TEXT NOT NULL,
			session_type TEXT NOT NULL DEFAULT '', label TEXT NOT NULL DEFAULT '',
			solution_id TEXT NOT NULL DEFAULT '', biz_role_id TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL DEFAULT '', board_task_id INTEGER, board_task_origin_session_id TEXT);
		CREATE TEMP TABLE agent_board_task(id INTEGER PRIMARY KEY, session_id TEXT, execution_json TEXT);
		CREATE TEMP TABLE agent_board_task_run(id INTEGER PRIMARY KEY, session_id TEXT, execution_json TEXT);
		CREATE TEMP TABLE users(id TEXT PRIMARY KEY, username TEXT NOT NULL, display_name TEXT, avatar_url TEXT);
		CREATE TEMP TABLE scheduled_task_sessions(session_id TEXT NOT NULL);
		CREATE TEMP TABLE sessions(
			id TEXT PRIMARY KEY, intent TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'created',
			created_at TEXT NOT NULL, updated_at TEXT NOT NULL, user_id TEXT,
			solution_id TEXT, solution_identity_json TEXT, biz_role_id TEXT,
			workspace_path TEXT, is_pinned BOOLEAN, pinned_at TEXT, is_headless BOOLEAN NOT NULL DEFAULT FALSE);
	` + statements); err != nil {
		t.Fatal(err)
	}
}

func decodeAgentBoard(t *testing.T, body string) any {
	t.Helper()
	var value any
	if err := json.Unmarshal([]byte(body), &value); err != nil {
		t.Fatalf("decode %s: %v", body, err)
	}
	return value
}

func TestAgentBoardListProjectsShape(t *testing.T) {
	store := agentBoardReadFixture(t, `
		INSERT INTO users(id,username,display_name) VALUES ('u1','alice','Alice');
		INSERT INTO agent_board_project(id,user_id,name,workspace_path,created_at,updated_at)
			VALUES (7,'u1','项目','/root/p','2026-01-02T03:04:05+00:00','2026-01-02T03:04:06+00:00');
		INSERT INTO agent_board_project_member(project_id,user_id,role,is_favorite,added_at)
			VALUES (7,'u1','owner',1,'2026-01-02T03:04:05+00:00');
	`)
	handler := NewAgentBoardReadHandler(store, extraAuthClient(t, "u1"))
	response := call(t, handler.ListProjects(), http.MethodGet, agentBoardProjectsPath, "", nil)
	if response.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
	want := `[{"id":7,"user_id":"u1","name":"项目","description":"","workspace_path":"/root/p",` +
		`"create_mode":"blank","status":"pending","created_at":"2026-01-02T03:04:05+00:00",` +
		`"updated_at":"2026-01-02T03:04:06+00:00","is_favorite":true,"owner_session_id":null,` +
		`"owner_username":"alice","owner_display_name":"Alice"}]`
	if got := strings.TrimSpace(response.Body.String()); got != want {
		t.Fatalf("body=%s\nwant=%s", got, want)
	}

	// A user with no membership sees an empty array, not null.
	other := call(t, NewAgentBoardReadHandler(store, extraAuthClient(t, "u2")).ListProjects(),
		http.MethodGet, agentBoardProjectsPath, "", nil)
	if got := strings.TrimSpace(other.Body.String()); got != `[]` {
		t.Fatalf("non-member body=%s", got)
	}
}

// A missing owner user row keeps the keys present and null, matching asdict()
// plus the None assignment in the Python route.
func TestAgentBoardListProjectsKeepsNullOwnerFields(t *testing.T) {
	store := agentBoardReadFixture(t, `
		INSERT INTO agent_board_project(id,user_id,name,created_at,updated_at)
			VALUES (8,'ghost','项目','2026-01-02T03:04:05+00:00','2026-01-02T03:04:05+00:00');
		INSERT INTO agent_board_project_member(project_id,user_id,role,added_at)
			VALUES (8,'u1','member','2026-01-02T03:04:05+00:00');
	`)
	response := call(t, NewAgentBoardReadHandler(store, extraAuthClient(t, "u1")).ListProjects(),
		http.MethodGet, agentBoardProjectsPath, "", nil)
	row := decodeAgentBoard(t, response.Body.String()).([]any)[0].(map[string]any)
	if value, present := row["owner_username"]; !present || value != nil {
		t.Fatalf("owner_username=%v present=%v", value, present)
	}
	if value, present := row["owner_display_name"]; !present || value != nil {
		t.Fatalf("owner_display_name=%v present=%v", value, present)
	}
}

// The response bytes are the contract: FastAPI's JSONResponse neither escapes
// HTML nor appends a newline, and an extension that snapshots or diffs the body
// would see the difference.
func TestAgentBoardResponseBytesMatchPython(t *testing.T) {
	store := agentBoardReadFixture(t, `
		INSERT INTO agent_board_project(id,user_id,name,created_at,updated_at)
			VALUES (21,'u1','R&D <团队>','2026-01-02T03:04:05+00:00','2026-01-02T03:04:05+00:00');
		INSERT INTO agent_board_project_member(project_id,user_id,role,added_at)
			VALUES (21,'u1','owner','2026-01-02T03:04:05+00:00');
	`)
	response := call(t, NewAgentBoardReadHandler(store, extraAuthClient(t, "u1")).ListProjects(),
		http.MethodGet, agentBoardProjectsPath, "", nil)
	body := response.Body.String()
	if strings.Contains(body, `\u0026`) || strings.Contains(body, `\u003c`) {
		t.Fatalf("HTML escaped: %s", body)
	}
	if !strings.Contains(body, "R&D <团队>") {
		t.Fatalf("user data rewritten: %s", body)
	}
	if strings.HasSuffix(body, "\n") {
		t.Fatalf("trailing newline: %q", body[len(body)-2:])
	}
}

// check-path is a Python route that shares the project prefix. The wildcard must
// not claim it: a project handler answering 404 there hides the import dialog's
// existence check instead of reaching the handler that implements it.
func TestAgentBoardProjectWildcardExcludesCheckPath(t *testing.T) {
	request := httptest.NewRequest(http.MethodGet, "/api/agent-board/projects/check-path", nil)
	if ownsRoute(request) {
		t.Fatal("check-path must not be owned by the project detail route")
	}
	if !ownsRoute(httptest.NewRequest(http.MethodGet, "/api/agent-board/projects/7", nil)) {
		t.Fatal("numeric project id must stay owned")
	}
}

// The Python route typed project_id as int, so a non-numeric id failed FastAPI
// validation with 422 before any handler ran. 404 would mean "no such project",
// which is a different answer.
func TestAgentBoardNonNumericProjectIDIs422(t *testing.T) {
	store := agentBoardReadFixture(t, "")
	handler := NewAgentBoardReadHandler(store, extraAuthClient(t, "u1"))
	for _, method := range []string{http.MethodGet, http.MethodPut, http.MethodDelete} {
		response := call(t, handler.GetProject(), method,
			"/api/agent-board/projects/abc", "", map[string]string{"project_id": "abc"})
		if response.Code != http.StatusUnprocessableEntity {
			t.Fatalf("%s status=%d body=%s", method, response.Code, response.Body.String())
		}
	}
}

func TestAgentBoardGetProjectVisibility(t *testing.T) {
	store := agentBoardReadFixture(t, `
		INSERT INTO agent_board_project(id,user_id,name,created_at,updated_at)
			VALUES (9,'alice','项目','2026-01-02T03:04:05+00:00','2026-01-02T03:04:05+00:00');
		INSERT INTO agent_board_project_member(project_id,user_id,role,added_at) VALUES
			(9,'alice','owner','2026-01-02T03:04:05+00:00'),
			(9,'bob','member','2026-01-02T03:04:06+00:00');
	`)
	member := call(t, NewAgentBoardReadHandler(store, extraAuthClient(t, "bob")).GetProject(),
		http.MethodGet, "/api/agent-board/projects/9", "", map[string]string{"project_id": "9"})
	if member.Code != http.StatusOK {
		t.Fatalf("member status=%d body=%s", member.Code, member.Body.String())
	}
	// Only the list route carries owner display fields; every other route is
	// plain asdict(project), so the keys must be absent rather than null.
	if strings.Contains(member.Body.String(), "owner_username") ||
		strings.Contains(member.Body.String(), "owner_display_name") {
		t.Fatalf("project detail leaked list-only owner fields: %s", member.Body.String())
	}
	outsider := call(t, NewAgentBoardReadHandler(store, extraAuthClient(t, "carol")).GetProject(),
		http.MethodGet, "/api/agent-board/projects/9", "", map[string]string{"project_id": "9"})
	if outsider.Code != http.StatusNotFound {
		t.Fatalf("outsider status=%d body=%s", outsider.Code, outsider.Body.String())
	}
	unauthenticated := call(t, NewAgentBoardReadHandler(store, rejectingAuthClient(t)).GetProject(),
		http.MethodGet, "/api/agent-board/projects/9", "", map[string]string{"project_id": "9"})
	if unauthenticated.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous status=%d", unauthenticated.Code)
	}
}

// Favourite is a per-member preference on the member row: one member's flag
// must not change another's, and a non-member gets 404 rather than creating a
// row.
func TestAgentBoardFavoriteIsMemberScoped(t *testing.T) {
	store := agentBoardReadFixture(t, `
		INSERT INTO agent_board_project(id,user_id,name,created_at,updated_at)
			VALUES (11,'alice','项目','2026-01-02T03:04:05+00:00','2026-01-02T03:04:05+00:00');
		INSERT INTO agent_board_project_member(project_id,user_id,role,is_favorite,added_at) VALUES
			(11,'alice','owner',0,'2026-01-02T03:04:05+00:00'),
			(11,'bob','member',0,'2026-01-02T03:04:06+00:00');
	`)
	alice := NewAgentBoardReadHandler(store, extraAuthClient(t, "alice"))
	favorited := call(t, alice.SetFavorite(), http.MethodPut,
		"/api/agent-board/projects/11/favorite", "", map[string]string{"project_id": "11"})
	if favorited.Code != http.StatusOK || !strings.Contains(favorited.Body.String(), `"is_favorite":true`) {
		t.Fatalf("favorite status=%d body=%s", favorited.Code, favorited.Body.String())
	}

	bob := NewAgentBoardReadHandler(store, extraAuthClient(t, "bob"))
	bobFavorites := call(t, bob.ListFavorites(), http.MethodGet, agentBoardFavoritesPath, "", nil)
	if got := strings.TrimSpace(bobFavorites.Body.String()); got != `[]` {
		t.Fatalf("bob favorites=%s", got)
	}
	aliceFavorites := call(t, alice.ListFavorites(), http.MethodGet, agentBoardFavoritesPath, "", nil)
	if !strings.Contains(aliceFavorites.Body.String(), `"id":11`) {
		t.Fatalf("alice favorites=%s", aliceFavorites.Body.String())
	}

	unfavorited := call(t, alice.SetFavorite(), http.MethodDelete,
		"/api/agent-board/projects/11/favorite", "", map[string]string{"project_id": "11"})
	if unfavorited.Code != http.StatusOK || !strings.Contains(unfavorited.Body.String(), `"is_favorite":false`) {
		t.Fatalf("unfavorite status=%d body=%s", unfavorited.Code, unfavorited.Body.String())
	}

	outsider := NewAgentBoardReadHandler(store, extraAuthClient(t, "carol"))
	rejected := call(t, outsider.SetFavorite(), http.MethodPut,
		"/api/agent-board/projects/11/favorite", "", map[string]string{"project_id": "11"})
	if rejected.Code != http.StatusNotFound {
		t.Fatalf("outsider favorite status=%d", rejected.Code)
	}
}

func TestAgentBoardListMembers(t *testing.T) {
	store := agentBoardReadFixture(t, `
		INSERT INTO users(id,username,display_name,avatar_url) VALUES ('alice','alice','Alice','http://a');
		INSERT INTO agent_board_project(id,user_id,name,created_at,updated_at)
			VALUES (13,'alice','项目','2026-01-02T03:04:05+00:00','2026-01-02T03:04:05+00:00');
		INSERT INTO agent_board_project_member(project_id,user_id,role,added_at) VALUES
			(13,'alice','owner','2026-01-02T03:04:05+00:00'),
			(13,'ghost','member','2026-01-02T03:04:06+00:00');
	`)
	response := call(t, NewAgentBoardReadHandler(store, extraAuthClient(t, "alice")).ListMembers(),
		http.MethodGet, "/api/agent-board/projects/13/members", "", map[string]string{"project_id": "13"})
	want := `[{"user_id":"alice","role":"owner","username":"alice","display_name":"Alice","avatar_url":"http://a","added_at":"2026-01-02T03:04:05+00:00"},` +
		`{"user_id":"ghost","role":"member","username":"ghost","display_name":null,"avatar_url":null,"added_at":"2026-01-02T03:04:06+00:00"}]`
	if response.Code != http.StatusOK || strings.TrimSpace(response.Body.String()) != want {
		t.Fatalf("status=%d body=%s\nwant=%s", response.Code, response.Body.String(), want)
	}
}

// drafts lists app-dev sessions no agent_board_session row claims, skips
// headless runs, and names an unnamed one 未命名.
func TestAgentBoardListDrafts(t *testing.T) {
	identity := `{"solution_id":"app-dev","source_ref":{"name":"app-dev","source":"builtin"}}`
	store := agentBoardReadFixture(t, `
		INSERT INTO sessions(id,intent,created_at,updated_at,user_id,solution_identity_json,is_headless)
			VALUES ('s1','  ','2026-01-01T00:00:00+00:00','2026-01-01T00:00:00+00:00','u1','`+identity+`',0);
		-- updated_at in the Go consumer's time.RFC3339Nano form: nine digits and
		-- a "Z". The response must still read like Python's isoformat output.
		INSERT INTO sessions(id,intent,created_at,updated_at,user_id,solution_identity_json,is_headless,biz_role_id)
			VALUES ('s2','做一个应用','2026-01-02T00:00:00+00:00','2026-01-03T00:00:00.123456789Z','u1','`+identity+`',0,'designer');
		-- Fraction ending in zero: isoformat keeps six digits (.120000), a
		-- "999999" layout would drop them to .12.
		INSERT INTO sessions(id,intent,created_at,updated_at,user_id,solution_identity_json,is_headless)
			VALUES ('s7','零结尾','2026-01-02T00:00:00+00:00','2026-01-08T00:00:00.120000Z','u1','`+identity+`',0);
		INSERT INTO sessions(id,intent,created_at,updated_at,user_id,solution_identity_json,is_headless)
			VALUES ('s3','已绑定','2026-01-04T00:00:00+00:00','2026-01-04T00:00:00+00:00','u1','`+identity+`',0);
		INSERT INTO sessions(id,intent,created_at,updated_at,user_id,solution_identity_json,is_headless)
			VALUES ('s4','headless','2026-01-05T00:00:00+00:00','2026-01-05T00:00:00+00:00','u1','`+identity+`',1);
		INSERT INTO sessions(id,intent,created_at,updated_at,user_id,solution_identity_json,is_headless)
			VALUES ('s5','别的解决方案','2026-01-06T00:00:00+00:00','2026-01-06T00:00:00+00:00','u1','{"solution_id":"other"}',0);
		INSERT INTO agent_board_session(project_id,session_id) VALUES (1,'s3');
		-- A scheduled execution bound to app-dev must stay out of the drafts
		-- list; the Python route excluded it with include_scheduled=False.
		INSERT INTO sessions(id,intent,created_at,updated_at,user_id,solution_identity_json,is_headless)
			VALUES ('s6','定时执行','2026-01-07T00:00:00+00:00','2026-01-07T00:00:00+00:00','u1','`+identity+`',0);
		INSERT INTO scheduled_task_sessions(session_id) VALUES ('s6');
	`)
	response := call(t, NewAgentBoardReadHandler(store, extraAuthClient(t, "u1")).ListDrafts(),
		http.MethodGet, agentBoardDraftsPath, "", nil)
	// The ORDER BY is is_pinned DESC, pinned_at DESC, created_at DESC. Both
	// columns are nullable on SQLite while created_at is not, so the clauses land
	// in two sort classes and the unfiltered NULLs compare as equal — the
	// resulting order is whatever the query produces, which is what this test
	// pins. The point of the case is the timestamp formatting, not the order.
	want := `[{"session_id":"s2","session_type":"draft","label":"做一个应用","biz_role_id":"designer","created_at":"2026-01-03T00:00:00.123456+00:00"},` +
		`{"session_id":"s7","session_type":"draft","label":"零结尾","biz_role_id":"default","created_at":"2026-01-08T00:00:00.120000+00:00"},` +
		`{"session_id":"s1","session_type":"draft","label":"未命名","biz_role_id":"default","created_at":"2026-01-01T00:00:00+00:00"}]`
	if response.Code != http.StatusOK || strings.TrimSpace(response.Body.String()) != want {
		t.Fatalf("status=%d body=%s\nwant=%s", response.Code, response.Body.String(), want)
	}
}

type boardQueryCounter struct{ queries atomic.Int64 }

func (c *boardQueryCounter) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	c.queries.Add(1)
	return ctx
}

func (*boardQueryCounter) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

func TestAgentBoardProjectSessions(t *testing.T) {
	for _, dialect := range []string{"SQLite", "PostgreSQL"} {
		t.Run(dialect, func(t *testing.T) {
			var db *sql.DB
			var counter boardQueryCounter
			postgres := dialect == "PostgreSQL"
			if postgres {
				dsn := os.Getenv("BLADE_TEST_POSTGRES_URL")
				if dsn == "" {
					t.Skip("BLADE_TEST_POSTGRES_URL not configured")
				}
				config, err := pgx.ParseConfig(dsn)
				if err != nil {
					t.Fatal(err)
				}
				config.Tracer = &counter
				db = stdlib.OpenDB(*config)
			} else {
				var err error
				db, err = sql.Open("sqlite", ":memory:")
				if err != nil {
					t.Fatal(err)
				}
			}
			seedAgentBoardReads(t, db, `
				INSERT INTO agent_board_project(id,user_id,name,workspace_path,created_at,updated_at) VALUES
					(7,'alice','Project','/root/shared','2026-01-01','2026-01-01'),
					(8,'alice','Empty','','2026-01-01','2026-01-01'),
					(9,'alice','Default','','2026-01-01','2026-01-01');
				INSERT INTO agent_board_project_member(id,project_id,user_id,role,added_at) VALUES
					(1,7,'alice','owner','2026-01-01'),(2,7,'bob','member','2026-01-01'),
					(3,8,'alice','owner','2026-01-01'),(4,9,'alice','owner','2026-01-01');
				INSERT INTO users(id,username,display_name) VALUES ('alice','alice-user','Alice');
				INSERT INTO agent_board_session(id,project_id,session_id,session_type,label,solution_id,biz_role_id,created_at,board_task_id,board_task_origin_session_id) VALUES
					(1,7,'current','coding','old','app-dev','default','2026-01-04',31,'origin'),
					(2,7,'prior','coding','board-label','','','2026-01-02',31,'origin'),
					(3,7,'missing','chat','orphan','','','2026-01-01',NULL,NULL),
					(4,7,'shared','chat','from-board','','','2026-01-03',NULL,NULL),
					(5,7,'invalid','chat','invalid-task','','','2026-01-05',32,NULL),
					(6,9,'default','chat','default','','','2026-01-06',NULL,NULL);
				INSERT INTO sessions(id,intent,created_at,updated_at,user_id,workspace_path,is_headless) VALUES
					('current','  New name  ','2026-01-01','2026-01-01','alice','/root/saved',TRUE),
					('prior','   ','2026-01-01','2026-01-01','deleted-user','/root/prior-saved',FALSE),
					('shared','','2026-01-01','2026-01-01',NULL,NULL,FALSE),
					('invalid','','2026-01-01','2026-01-01',NULL,'/root/ignored-after-error',FALSE),
					('default','','2026-01-01','2026-01-01',NULL,NULL,FALSE);
				INSERT INTO agent_board_task(id,session_id,execution_json) VALUES
					(30,'current','{"workspace_path":"/root/older-task"}'),
					(31,'current','{"workspace_path":"/root/.blade/worktrees/7/sessions/current"}'),
					(32,'invalid','invalid JSON'),
					(33,'missing','{"workspace_path":"/root/without-conversation"}');
				INSERT INTO agent_board_task_run(id,session_id,execution_json) VALUES
					(1,'prior','{"workspace_path":"/root/.blade/worktrees/7/sessions/prior"}'),
					(2,'current','{"workspace_path":"/root/run-should-not-win"}');
			`)
			store := agentboard.NewStore(db, postgres)
			for _, tc := range []struct {
				user, id        string
				status, queries int
			}{
				{"alice", "7", 200, 2},
				{"bob", "7", 200, 2},
				{"carol", "7", 404, 1},
				{"alice", "99", 404, 1},
				{"alice", "8", 200, 2},
				{"alice", "9", 200, 2},
			} {
				handler := NewAgentBoardReadHandler(store, extraAuthClient(t, tc.user)).ListProjectSessions()
				counter.queries.Store(0)
				resp := call(t, handler, http.MethodGet, "/api/agent-board/projects/"+tc.id+"/sessions", "", map[string]string{"project_id": tc.id})
				if resp.Code != tc.status {
					t.Fatalf("user=%s project=%s status=%d body=%s", tc.user, tc.id, resp.Code, resp.Body)
				}
				if postgres && int(counter.queries.Load()) != tc.queries {
					t.Fatalf("user=%s project=%s queries=%d want %d", tc.user, tc.id, counter.queries.Load(), tc.queries)
				}
				switch tc.id {
				case "8":
					if resp.Body.String() != "[]" {
						t.Fatalf("empty project must return an array, got %s", resp.Body)
					}
				case "9":
					var rows []agentboard.ProjectSession
					if err := json.Unmarshal(resp.Body.Bytes(), &rows); err != nil || len(rows) != 1 ||
						rows[0].WorkspacePath == nil || *rows[0].WorkspacePath != "/root/智能助手工作空间/default" {
						t.Fatalf("default workspace: %s (%v)", resp.Body, err)
					}
				case "7":
					if tc.status != 200 {
						continue
					}
					got := decodeAgentBoard(t, resp.Body.String())
					want := decodeAgentBoard(t, `[
						{"id":3,"project_id":7,"session_id":"missing","session_type":"chat","label":"orphan","solution_id":"","biz_role_id":"","created_at":"2026-01-01","board_task_id":null,"board_task_origin_session_id":null,"workspace_path":null,"workspace_mode":"shared_workspace","is_headless":false,"owner_user_id":null,"owner_username":null,"owner_display_name":null},
						{"id":2,"project_id":7,"session_id":"prior","session_type":"coding","label":"board-label","solution_id":"","biz_role_id":"","created_at":"2026-01-02","board_task_id":31,"board_task_origin_session_id":"origin","workspace_path":"/root/prior-saved","workspace_mode":"shared_workspace","is_headless":false,"owner_user_id":"deleted-user","owner_username":null,"owner_display_name":null},
						{"id":4,"project_id":7,"session_id":"shared","session_type":"chat","label":"from-board","solution_id":"","biz_role_id":"","created_at":"2026-01-03","board_task_id":null,"board_task_origin_session_id":null,"workspace_path":"/root/shared","workspace_mode":"shared_workspace","is_headless":false,"owner_user_id":null,"owner_username":null,"owner_display_name":null},
						{"id":1,"project_id":7,"session_id":"current","session_type":"coding","label":"New name","solution_id":"app-dev","biz_role_id":"default","created_at":"2026-01-04","board_task_id":31,"board_task_origin_session_id":"origin","workspace_path":"/root/.blade/worktrees/7/sessions/current","workspace_mode":"git_worktree","is_headless":true,"owner_user_id":"alice","owner_username":"alice-user","owner_display_name":"Alice"},
						{"id":5,"project_id":7,"session_id":"invalid","session_type":"chat","label":"invalid-task","solution_id":"","biz_role_id":"","created_at":"2026-01-05","board_task_id":32,"board_task_origin_session_id":null,"workspace_path":"/root/shared","workspace_mode":"shared_workspace","is_headless":false,"owner_user_id":null,"owner_username":null,"owner_display_name":null}
					]`)
					if !reflect.DeepEqual(got, want) {
						t.Fatalf("unexpected project sessions: %s", resp.Body)
					}
				}
			}
		})
	}
}
