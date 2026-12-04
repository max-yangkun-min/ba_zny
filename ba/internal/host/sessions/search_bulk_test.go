package sessions

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

const bulkSearchSessions = 320

func bulkSearchFixture(t testing.TB, withHistory bool) (*Reader, string) {
	t.Helper()
	db := fixture(t)
	t.Cleanup(func() { db.Close() })
	root := t.TempDir()
	writeSearchStartupStateForTest(t, root, searchStartupReady, "fixture")
	_, err := db.Exec(`
		DELETE FROM sessions;
		CREATE TABLE session_search_documents (session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,body TEXT NOT NULL,history_signature TEXT NOT NULL,indexed_at TEXT NOT NULL);
		CREATE TABLE session_search_files (session_id TEXT NOT NULL,path TEXT NOT NULL,name TEXT NOT NULL,user_id TEXT NOT NULL);
		CREATE TABLE session_search_file_indexes (session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,indexed_at TEXT NOT NULL);
	`)
	if err != nil {
		t.Fatal(err)
	}
	for i := range bulkSearchSessions {
		id := fmt.Sprintf("bulk-%03d", i)
		body := fmt.Sprintf("归档会话 unique-%03d", i)
		signature := "visible-v2:1:1"
		if withHistory {
			dir := filepath.Join(root, id, ".blade", "history")
			if err := os.MkdirAll(dir, 0700); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(dir, "session.jsonl")
			record := fmt.Sprintf("{\"id\":\"message\",\"kind\":\"message\",\"message\":{\"role\":\"user\",\"content\":%q}}\n", body)
			if err := os.WriteFile(path, []byte(record), 0600); err != nil {
				t.Fatal(err)
			}
			stat, err := os.Stat(path)
			if err != nil {
				t.Fatal(err)
			}
			signature = fmt.Sprintf("visible-v2:%d:%d", stat.Size(), stat.ModTime().UnixNano())
		}
		updated := fmt.Sprintf("2026-01-01T00:00:00.%03dZ", i)
		if _, err := db.Exec(`INSERT INTO sessions (id,intent,status,created_at,updated_at,user_id,disable_tools_json)
			VALUES (?, '标题', 'created', ?, ?, 'u1', '[]')`, id, updated, updated); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(`INSERT INTO session_search_documents VALUES (?, 'u1', ?, ?, 'ready')`, id, body, signature); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(`INSERT INTO session_search_file_indexes VALUES (?, 'u1', 'ready')`, id); err != nil {
			t.Fatal(err)
		}
	}
	return NewReader(db, SQLite), root
}

func TestConversationSearchBulkDoesNotReadHistoriesOrCapCandidates(t *testing.T) {
	reader, root := bulkSearchFixture(t, false)
	user := "u1"
	opts := ListOptions{UserID: &user, Limit: 2}
	global, err := reader.Search(t.Context(), root, user, "no match", 20)
	if err != nil || len(global.Items) != 0 || global.Indexing || global.Truncated {
		t.Fatalf("global no match: %+v %v", global, err)
	}
	list, err := reader.SearchList(t.Context(), "no match", opts)
	if err != nil || list.Total != 0 || len(list.Hits) != 0 || list.Indexing || list.ContentMatchTruncated {
		t.Fatalf("list no match: %+v %v", list, err)
	}

	// Every indexed session has a unique term, including the oldest 120 that
	// used to fall outside the request-time 200-candidate scan.
	for i := range bulkSearchSessions {
		id := fmt.Sprintf("bulk-%03d", i)
		query := fmt.Sprintf("unique-%03d", i)
		global, err := reader.Search(t.Context(), root, user, query, 20)
		if err != nil || len(global.Items) != 1 || global.Items[0].Session.ID != id || global.Indexing {
			t.Fatalf("global %s: %+v %v", id, global, err)
		}
		list, err := reader.SearchList(t.Context(), query, opts)
		if err != nil || len(list.Hits) != 1 || list.Hits[0].Session.ID != id || list.Indexing {
			t.Fatalf("list %s: %+v %v", id, list, err)
		}
	}
	opts.Offset = 199
	list, err = reader.SearchList(t.Context(), "归", opts)
	if err != nil || list.Total != 200 || !list.ContentMatchTruncated || len(list.Hits) != 1 || list.Hits[0].Session.ID != "bulk-120" {
		t.Fatalf("list result cap: %+v %v", list, err)
	}
}

func BenchmarkConversationSearchNoMatch(b *testing.B) {
	reader, root := bulkSearchFixture(b, true)
	user := "u1"
	opts := ListOptions{UserID: &user, Limit: 20}
	b.Run("global", func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			result, err := reader.Search(b.Context(), root, user, "no match", 20)
			if err != nil || len(result.Items) != 0 || result.Indexing {
				b.Fatalf("global: %+v %v", result, err)
			}
		}
	})
	b.Run("list", func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			result, err := reader.SearchList(b.Context(), "no match", opts)
			if err != nil || result.Total != 0 || result.Indexing {
				b.Fatalf("list: %+v %v", result, err)
			}
		}
	})
}
