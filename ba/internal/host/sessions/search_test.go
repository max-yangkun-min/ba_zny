package sessions

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	_ "modernc.org/sqlite"
)

func TestSearchSQLiteIsolatesUserAndEscapesLike(t *testing.T) {
	db := fixture(t)
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE session_search_documents (session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,body TEXT NOT NULL,history_signature TEXT NOT NULL,indexed_at TEXT NOT NULL); CREATE TABLE session_search_files (session_id TEXT NOT NULL,path TEXT NOT NULL,user_id TEXT NOT NULL,name TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(session_id,path))`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO session_search_documents VALUES ('s1','u1','黄河 budget forecast','missing','2026-01-01T00:00:00Z'),('s2','u2','黄河 secret budget','missing','2026-01-01T00:00:00Z'); INSERT INTO session_search_files VALUES ('s1','docs/黄河-budget.txt','u1','黄河-budget.txt','2026-01-01T00:00:00Z')`); err != nil {
		t.Fatal(err)
	}
	reader, workspace := NewReader(db, SQLite), t.TempDir()
	for _, query := range []string{"budget", " 黄 ", "b"} {
		result, err := reader.Search(t.Context(), workspace, "u1", query, 100)
		if err != nil || len(result.Items) != 2 ||
			result.Items[0].Session.ID != "s1" || result.Items[0].Type != "file" ||
			result.Items[1].Session.ID != "s1" || result.Items[1].Type != "conversation" {
			t.Fatalf("search %q: %+v, %v", query, result, err)
		}
	}
	if result, err := reader.Search(t.Context(), workspace, "u1", "bud_", 100); err != nil || len(result.Items) != 0 {
		t.Fatalf("LIKE escaping failed: %+v err=%v", result.Items, err)
	}
}

func TestSearchStaleHistoryFallbackIsBounded(t *testing.T) {
	db := fixture(t)
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE session_search_documents (session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,body TEXT NOT NULL,history_signature TEXT NOT NULL,indexed_at TEXT NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	historyDir := filepath.Join(root, "s1", ".blade", "history")
	if err := os.MkdirAll(historyDir, 0o755); err != nil {
		t.Fatal(err)
	}
	history := `{"id":"user-1","kind":"message","message":{"role":"user","content":"fresh budget note"}}
`
	path := filepath.Join(historyDir, "session.jsonl")
	if err := os.WriteFile(path, []byte(history), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO session_search_documents VALUES ('s1','u1','old text','0:0','2026-01-01T00:00:00Z')`); err != nil {
		t.Fatal(err)
	}
	result, err := NewReader(db, SQLite).Search(context.Background(), root, "u1", "budget", 100)
	if err != nil || len(result.Items) != 1 || result.Items[0].Matched != SearchMatchContent || !result.Indexing {
		t.Fatalf("stale fallback failed: %+v err=%v", result, err)
	}
}

func TestSearchWorksWithSingleSQLiteConnection(t *testing.T) {
	db := fixture(t)
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(`CREATE TABLE session_search_documents (session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,body TEXT NOT NULL,history_signature TEXT NOT NULL,indexed_at TEXT NOT NULL); CREATE TABLE session_search_files (session_id TEXT NOT NULL,path TEXT NOT NULL,user_id TEXT NOT NULL,name TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(session_id,path)); CREATE TABLE session_search_file_indexes (session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,indexed_at TEXT NOT NULL); CREATE TABLE agent_board_session (session_id TEXT PRIMARY KEY); CREATE TABLE session_service_routes (session_id TEXT PRIMARY KEY,service_url TEXT NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	result, err := NewReader(db, SQLite).Search(context.Background(), t.TempDir(), "u1", "one", 50)
	if err != nil || len(result.Items) != 1 {
		t.Fatalf("single-connection search failed: %+v err=%v", result, err)
	}
}

func TestSearchAllowsSandboxRuntimeSessions(t *testing.T) {
	db := fixture(t)
	defer db.Close()
	if _, err := db.Exec(`
		CREATE TABLE agent_board_session (session_id TEXT PRIMARY KEY);
		CREATE TABLE session_service_routes(session_id TEXT PRIMARY KEY,service_url TEXT);
 INSERT INTO session_service_routes VALUES('s1','http://127.0.0.1:18028');
		CREATE TABLE session_search_documents (
			session_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, body TEXT NOT NULL,
			history_signature TEXT NOT NULL, indexed_at TEXT NOT NULL
		);
		INSERT INTO session_search_documents VALUES
			('s1', 'u1', 'sandbox body', 'missing', '2026-01-01T00:00:00Z');
	`); err != nil {
		t.Fatal(err)
	}
	t.Setenv("BLADE_AGENT_SERVICE_URL", "http://127.0.0.1:18020")
	result, err := NewReader(db, SQLite).Search(context.Background(), t.TempDir(), "u1", "one", 50)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Items) != 1 || result.Items[0].Session.ID != "s1" {
		t.Fatalf("sandbox session was filtered: %+v", result)
	}
}

func TestSearchPendingFileMarkerReportsIndexing(t *testing.T) {
	db := fixture(t)
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE session_search_documents (session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,body TEXT NOT NULL,history_signature TEXT NOT NULL,indexed_at TEXT NOT NULL); CREATE TABLE session_search_files (session_id TEXT NOT NULL,path TEXT NOT NULL,user_id TEXT NOT NULL,name TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(session_id,path)); CREATE TABLE session_search_file_indexes (session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,indexed_at TEXT NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	writeSearchStartupStateForTest(t, root, "ready", "generation-1")
	workspacePath := filepath.Join(root, "workspace")
	if err := os.MkdirAll(workspacePath, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE sessions SET workspace_path=? WHERE id='s1'; INSERT INTO session_search_documents VALUES ('s1','u1','','missing','2026-01-01T00:00:00Z'); INSERT INTO session_search_file_indexes VALUES ('s1','u1','pending:new-generation')`, workspacePath); err != nil {
		t.Fatal(err)
	}
	reader := NewReader(db, SQLite)
	result, err := reader.Search(context.Background(), root, "u1", "one", 50)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Indexing {
		t.Fatalf("pending file marker should report indexing: %+v", result)
	}
	if _, err := db.Exec(`UPDATE session_search_file_indexes SET indexed_at='2026-01-01T00:00:00Z' WHERE session_id='s1'`); err != nil {
		t.Fatal(err)
	}
	result, err = reader.Search(context.Background(), root, "u1", "one", 50)
	if err != nil {
		t.Fatal(err)
	}
	if result.Indexing {
		t.Fatalf("completed file marker should not report indexing: %+v", result)
	}
}

func TestFileIndexingFollowsConfiguredWorkspaceSymlink(t *testing.T) {
	db := fixture(t)
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE session_search_file_indexes (session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,indexed_at TEXT NOT NULL);
		CREATE TABLE session_search_documents (session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,body TEXT NOT NULL,history_signature TEXT NOT NULL,indexed_at TEXT NOT NULL);
		INSERT INTO session_search_documents VALUES ('s1','u1','','missing','')`); err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	writeSearchStartupStateForTest(t, workspace, searchStartupReady, "generation-1")
	target := filepath.Join(t.TempDir(), "configured-target")
	if err := os.MkdirAll(target, 0o755); err != nil {
		t.Fatal(err)
	}
	configured := filepath.Join(t.TempDir(), "configured-link")
	if err := os.Symlink(target, configured); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if _, err := db.Exec(`UPDATE sessions SET workspace_path=? WHERE id='s1'; INSERT INTO session_search_file_indexes VALUES ('s1','u1','')`, configured); err != nil {
		t.Fatal(err)
	}
	reader := NewReader(db, SQLite)
	result, err := reader.Search(context.Background(), workspace, "u1", "one", 10)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Indexing {
		t.Fatal("configured workspace symlink should be treated as an existing directory")
	}
}

func TestSearchPendingFileMarkerSurvivesMissingWorkspace(t *testing.T) {
	db := fixture(t)
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE session_search_documents (session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,body TEXT NOT NULL,history_signature TEXT NOT NULL,indexed_at TEXT NOT NULL); CREATE TABLE session_search_files (session_id TEXT NOT NULL,path TEXT NOT NULL,user_id TEXT NOT NULL,name TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(session_id,path)); CREATE TABLE session_search_file_indexes (session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,indexed_at TEXT NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	writeSearchStartupStateForTest(t, root, "ready", "generation-1")
	if _, err := db.Exec(`INSERT INTO session_search_documents VALUES ('s1','u1','','missing','2026-01-01T00:00:00Z'); INSERT INTO session_search_file_indexes VALUES ('s1','u1','pending:missing-workspace')`); err != nil {
		t.Fatal(err)
	}
	result, err := NewReader(db, SQLite).Search(context.Background(), root, "u1", "one", 50)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Indexing {
		t.Fatalf("pending marker must remain incomplete when workspace is missing: %+v", result)
	}
}

func TestSearchKeepsResultsWhenOwnerMappingIsTemporarilyUnavailable(t *testing.T) {
	db := fixture(t)
	defer db.Close()
	if _, err := db.Exec(`
		CREATE TABLE session_search_documents (
			session_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, body TEXT NOT NULL,
			history_signature TEXT NOT NULL, indexed_at TEXT NOT NULL
		);
		CREATE TABLE session_search_file_indexes (
			session_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, indexed_at TEXT NOT NULL
		);
		UPDATE sessions SET workspace_path='/root/智能助手工作空间/s1' WHERE id='s1';
		INSERT INTO session_search_documents VALUES
			('s1','u1','', 'missing', '2026-01-01T00:00:00Z');
		INSERT INTO session_search_file_indexes VALUES ('s1','u1','');
	`); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	writeSearchStartupStateForTest(t, root, "ready", "generation-1")
	reader := NewReader(db, SQLite)
	reader.SetUserIDResolver(func(context.Context, string) (string, error) {
		return "", errors.New("Blade OS unavailable")
	}, true)
	result, err := reader.Search(context.Background(), root, "u1", "one", 50)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Items) != 1 || !result.Indexing {
		t.Fatalf("search should keep indexed results and report indexing: %+v", result)
	}
}

func TestConversationSearchSharesVisibleProjectionAndDefersLargeHistory(t *testing.T) {
	for _, driver := range []string{"sqlite", "pgx"} {
		t.Run(driver, func(t *testing.T) {
			root := t.TempDir()
			sqlite := fixture(t)
			t.Cleanup(func() { sqlite.Close() })
			db := sqlite
			dialect := SQLite
			if driver == "pgx" {
				var schema string
				if err := db.QueryRow("SELECT sql FROM sqlite_master WHERE name='sessions'").Scan(&schema); err != nil {
					t.Fatal(err)
				}
				db = hotReadTestDB(t, driver, root)
				dialect = PostgreSQL
				if _, err := db.Exec(schema + `; CREATE TABLE scheduled_task_sessions(session_id TEXT,task_id TEXT);
INSERT INTO sessions(id,intent,status,created_at,updated_at,user_id,disable_tools_json) VALUES ('s1','标题','created','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','u1','[]')`); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := db.Exec(`UPDATE sessions SET intent='标题' WHERE id='s1';
CREATE TABLE session_search_documents (session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,body TEXT NOT NULL,history_signature TEXT NOT NULL,indexed_at TEXT NOT NULL);
CREATE TABLE session_search_files (session_id TEXT NOT NULL,path TEXT NOT NULL,user_id TEXT NOT NULL,name TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE session_search_file_indexes (session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,indexed_at TEXT NOT NULL);
INSERT INTO session_search_file_indexes VALUES ('s1','u1','ready');
INSERT INTO session_search_files VALUES ('s1','private-directory/report.txt','u1','report.txt','')`); err != nil {
				t.Fatal(err)
			}
			writeSearchStartupStateForTest(t, root, "ready", "test")
			path := filepath.Join(root, "s1", ".blade", "history", "session.jsonl")
			if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
				t.Fatal(err)
			}
			history := `{"id":"secret-entry-id","kind":"message","message":{"role":"user","content":"黄河 <system-reminder>secret-reminder</system-reminder> River"}}
{"id":"old","parent_id":"secret-entry-id","kind":"message","message":{"role":"assistant","content":"secret-old-branch"}}
{"kind":"rewind_marker","target_id":"secret-entry-id"}
{"id":"tool","parent_id":"secret-entry-id","kind":"message","message":{"role":"tool","content":"secret-tool-output"}}
{"id":"summary","parent_id":"tool","kind":"compaction","message":{"role":"user","content":"secret-compaction"}}
{"id":"context","parent_id":"summary","kind":"context","message":{"role":"user","content":"secret-context"}}
{"id":"plan","parent_id":"context","kind":"plan_update","message":{"role":"assistant","content":"secret-plan"}}
{"id":"reply","parent_id":"plan","kind":"message","message":{"role":"assistant","_reasoning":"secret-reasoning","content":[{"type":"text","text":"答复"},{"type":"text","text":{"key":"secret-json-key"}},{"type":"reasoning","text":"secret-reasoning-part"}]}}
`
			if err := os.WriteFile(path, []byte(history), 0600); err != nil {
				t.Fatal(err)
			}
			reader := NewReader(db, dialect)
			user := "u1"
			options := ListOptions{UserID: &user, Limit: 10}
			search := func(q string, want int, pending bool) {
				t.Helper()
				global, err := reader.Search(t.Context(), root, user, q, 10)
				if err != nil || len(global.Items) != want || global.Indexing != pending {
					t.Fatalf("global %q: %+v %v", q, global, err)
				}
				list, err := reader.SearchList(t.Context(), root, q, options)
				if err != nil || len(list.Hits) != want || list.Total != want {
					t.Fatalf("list %q: %+v %v", q, list, err)
				}
			}
			for _, q := range []string{"黄", "V", "答"} {
				search(q, 1, true)
			}
			for _, q := range []string{"secret-", "_reasoning", "private-directory"} {
				search(q, 0, true)
			}
			result, err := reader.Search(t.Context(), root, user, "report", 10)
			if err != nil || len(result.Items) != 1 || result.Items[0].Matched != SearchMatchName {
				t.Fatalf("file name search: %+v %v", result, err)
			}

			largeHistory := history + `{"id":"large-tool","parent_id":"reply","kind":"message","message":{"role":"tool","content":"` +
				strings.Repeat("x", SearchHistoryByteBudget) + `"}}
{"id":"tail","parent_id":"large-tool","kind":"message","message":{"role":"assistant","content":"末尾 budget"}}
`
			if err := os.WriteFile(path, []byte(largeHistory), 0600); err != nil {
				t.Fatal(err)
			}
			var refreshes [][]string
			reader.SetSearchRefresh(func(_ context.Context, ids []string) { refreshes = append(refreshes, ids) })
			search("末", 0, true)
			list, err := reader.SearchList(t.Context(), root, "标", options)
			if err != nil || !list.Indexing || len(list.Hits) != 1 || !reflect.DeepEqual(refreshes, [][]string{{"s1"}, {"s1"}, {"s1"}}) {
				t.Fatalf("pending list: %+v; refreshes: %v; err: %v", list, refreshes, err)
			}

			stat, err := os.Stat(path)
			if err != nil {
				t.Fatal(err)
			}
			signature := fmt.Sprintf("visible-v2:%d:%d", stat.Size(), stat.ModTime().UnixNano())
			// An indexed match close to the end must reach both callers with
			// just enough of the text for a snippet.
			body := "黄河 River\n\n答复\n\n" + strings.Repeat("x", 4000) + " 末尾 budget"
			_, err = db.Exec("INSERT INTO session_search_documents VALUES ('s1','u1',"+reader.bind(1)+","+reader.bind(2)+",'ready')", body, signature)
			if err != nil {
				t.Fatal(err)
			}
			for _, q := range []string{"黄", "V", "答", "末", "B"} {
				search(q, 1, false)
			}
			result, err = reader.Search(t.Context(), root, user, "末", 10)
			if err != nil || len(result.Items) != 1 || !strings.Contains(result.Items[0].Snippet, "末尾 budget") {
				t.Fatalf("indexed tail snippet: %+v %v", result, err)
			}
		})
	}
}

func TestSearchStaleDocumentsDoNotCrowdOutOlderFreshMatch(t *testing.T) {
	db := fixture(t)
	defer db.Close()
	root := t.TempDir()
	_, err := db.Exec(`
		CREATE TABLE session_search_documents (
			session_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, body TEXT NOT NULL, history_signature TEXT NOT NULL, indexed_at TEXT NOT NULL
		);
		CREATE TABLE session_search_files (
			session_id TEXT NOT NULL, path TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(session_id, path)
		);
	`)
	if err != nil {
		t.Fatal(err)
	}
	writeSession := func(id, updatedAt, diskText, indexedBody string, freshSig bool) {
		t.Helper()
		dir := filepath.Join(root, id, ".blade", "history")
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(dir, "session.jsonl")
		raw := fmt.Sprintf("{\"id\":\"u1\",\"kind\":\"message\",\"message\":{\"role\":\"user\",\"content\":%q}}\n", diskText)
		if err := os.WriteFile(path, []byte(raw), 0600); err != nil {
			t.Fatal(err)
		}
		stat, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		sig := "visible-v2:0:0"
		if freshSig {
			sig = fmt.Sprintf("visible-v2:%d:%d", stat.Size(), stat.ModTime().UnixNano())
		}
		if _, err := db.Exec(`UPDATE sessions SET user_id='u1', intent=?, updated_at=? WHERE id=?`, "标题 "+id, updatedAt, id); err != nil {
			t.Fatal(err)
		}
		res, err := db.Exec(`INSERT OR IGNORE INTO sessions(id, user_id, intent, status, created_at, updated_at, is_pinned, disable_tools_json) SELECT ?, 'u1', ?, 'completed', created_at, ?, 0, disable_tools_json FROM sessions WHERE id='s1'`,
			id, "标题 "+id, updatedAt)
		if err != nil {
			t.Fatal(err)
		}
		_ = res
		if _, err := db.Exec(`INSERT INTO session_search_documents(session_id, user_id, body, history_signature, indexed_at) VALUES (?,?,?,?,'ready')`,
			id, "u1", indexedBody, sig); err != nil {
			t.Fatal(err)
		}
	}
	// Two newer sessions have stale indexed bodies matching "target" whose
	// current disk histories no longer match "target".
	writeSession("s-new-1", "2026-11-25T10:03:00Z", "unrelated text", "old target text", false)
	writeSession("s-new-2", "2026-11-25T10:02:00Z", "unrelated text", "old target text", false)
	// An older freshly indexed session still matches "target".
	writeSession("s-old-fresh", "2026-11-25T10:01:00Z", "fresh target text", "fresh target text", true)
	if _, err := db.Exec(`DELETE FROM sessions WHERE id NOT IN ('s-new-1','s-new-2','s-old-fresh')`); err != nil {
		t.Fatal(err)
	}

	reader := NewReader(db, SQLite)
	// limit=1 asks searchConversationRows for limit=2; stale rows must not
	// consume that SQL limit and hide s-old-fresh.
	result, err := reader.Search(t.Context(), root, "u1", "target", 1)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Items) != 1 || result.Items[0].Session.ID != "s-old-fresh" {
		t.Fatalf("expected s-old-fresh, got %+v", result)
	}
	if result.Truncated {
		t.Fatalf("unexpected truncated=true when only 1 fresh match exists: %+v", result)
	}
}
