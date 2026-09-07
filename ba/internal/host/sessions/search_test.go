package sessions

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	_ "modernc.org/sqlite"
)

func TestSearchSQLiteIsolatesUserAndEscapesLike(t *testing.T) {
	db := fixture(t)
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE session_search_documents (session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,body TEXT NOT NULL,history_signature TEXT NOT NULL,indexed_at TEXT NOT NULL); CREATE TABLE session_search_files (session_id TEXT NOT NULL,path TEXT NOT NULL,user_id TEXT NOT NULL,name TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(session_id,path))`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO session_search_documents VALUES ('s1','u1','budget forecast','missing','2026-01-01T00:00:00Z'),('s2','u2','secret budget','missing','2026-01-01T00:00:00Z'); INSERT INTO session_search_files VALUES ('s1','docs/budget.txt','u1','budget.txt','2026-01-01T00:00:00Z')`); err != nil {
		t.Fatal(err)
	}
	result, err := NewReader(db, SQLite).Search(context.Background(), t.TempDir(), "u1", "budget", 100)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Items) != 2 || result.Items[0].Session.ID != "s1" || result.Items[1].Session.ID != "s1" || (result.Items[0].Type != "file" && result.Items[1].Type != "file") {
		t.Fatalf("unexpected search result: %+v", result)
	}
	if result, err = NewReader(db, SQLite).Search(context.Background(), t.TempDir(), "u1", "bud_", 100); err != nil || len(result.Items) != 0 {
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
	history := `{"kind":"message","message":{"role":"user","content":"fresh budget note"}}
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
	if _, err := db.Exec(`CREATE TABLE session_search_documents (session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,body TEXT NOT NULL,history_signature TEXT NOT NULL,indexed_at TEXT NOT NULL); CREATE TABLE session_search_files (session_id TEXT NOT NULL,path TEXT NOT NULL,user_id TEXT NOT NULL,name TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(session_id,path)); CREATE TABLE session_search_file_indexes (session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,indexed_at TEXT NOT NULL); CREATE TABLE agent_board_session (session_id TEXT PRIMARY KEY); CREATE TABLE session_runtime (session_id TEXT PRIMARY KEY,runtime_type TEXT NOT NULL); CREATE TABLE session_service_routes (session_id TEXT PRIMARY KEY,service_url TEXT NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	result, err := NewReader(db, SQLite).Search(context.Background(), t.TempDir(), "u1", "one", 50)
	if err != nil || len(result.Items) != 1 {
		t.Fatalf("single-connection search failed: %+v err=%v", result, err)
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

func TestSearchPendingFileMarkerSurvivesMissingWorkspace(t *testing.T) {
	db := fixture(t)
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE session_search_documents (session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,body TEXT NOT NULL,history_signature TEXT NOT NULL,indexed_at TEXT NOT NULL); CREATE TABLE session_search_files (session_id TEXT NOT NULL,path TEXT NOT NULL,user_id TEXT NOT NULL,name TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(session_id,path)); CREATE TABLE session_search_file_indexes (session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,indexed_at TEXT NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	writeSearchStartupStateForTest(t, root, "ready", "generation-1")
	// The marker was durably fenced before the source workspace disappeared.
	// There is intentionally no workspace directory to stat here.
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
