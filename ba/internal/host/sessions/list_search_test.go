package sessions

import (
	"context"
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"
)

func TestListSearchPythonFixture(t *testing.T) {
	data, err := os.ReadFile("../../server/testdata/session_list_search.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name          string  `json:"name"`
		Query         string  `json:"q"`
		UserID        *string `json:"user_id"`
		Limit, Offset int
		Rows          []map[string]any
		Documents     map[string]string
		DirtySession  string `json:"dirty_session"`
		Expected      struct {
			Total     int
			Truncated bool `json:"content_match_truncated"`
			Indexing  bool `json:"indexing"`
			Hits      []struct {
				ID    string
				Match ListSearchMatch
			}
		}
	}
	if err = json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			db := fixture(t)
			defer db.Close()
			if _, err := db.Exec("DELETE FROM sessions"); err != nil {
				t.Fatal(err)
			}
			columns := strings.Split(sessionColumns, ",")
			holders := make([]string, len(columns))
			for i := range holders {
				holders[i] = "?"
			}
			for _, row := range c.Rows {
				values := make([]any, len(columns))
				for i, col := range columns {
					values[i] = row[col]
					if col == "subagent_readonly" && values[i] == nil {
						values[i] = false
					}
					// The column is NOT NULL, and a fixture row describes a
					// sandbox session unless it says otherwise.
					if col == "runtime_kind" && values[i] == nil {
						values[i] = RuntimeSandbox
					}
				}
				if _, err := db.Exec("INSERT INTO sessions("+sessionColumns+") VALUES("+strings.Join(holders, ",")+")", values...); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := db.Exec(`CREATE TABLE session_search_documents (
				session_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, body TEXT NOT NULL,
				history_signature TEXT NOT NULL, indexed_at TEXT NOT NULL
			); INSERT INTO session_search_documents
				SELECT id, user_id, '', 'missing', 'ready' FROM sessions WHERE user_id IS NOT NULL`); err != nil {
				t.Fatal(err)
			}
			for id, body := range c.Documents {
				if _, err := db.Exec("UPDATE session_search_documents SET body=? WHERE session_id=?", body, id); err != nil {
					t.Fatal(err)
				}
			}
			if c.DirtySession != "" {
				if _, err := db.Exec("UPDATE session_search_documents SET history_signature='dirty:fixture' WHERE session_id=?", c.DirtySession); err != nil {
					t.Fatal(err)
				}
			}
			result, err := NewReader(db, SQLite).SearchList(context.Background(), c.Query, ListOptions{UserID: c.UserID, Limit: c.Limit, Offset: c.Offset})
			if err != nil {
				t.Fatal(err)
			}
			if result.Total != c.Expected.Total || result.Indexing != c.Expected.Indexing || result.ContentMatchTruncated != c.Expected.Truncated || len(result.Hits) != len(c.Expected.Hits) {
				t.Fatalf("result=%+v expected=%+v", result, c.Expected)
			}
			for i, hit := range result.Hits {
				expected := c.Expected.Hits[i]
				if hit.Session.ID != expected.ID || !reflect.DeepEqual(hit.Match, expected.Match) {
					t.Fatalf("hit[%d]=%+v expected=%+v", i, hit, expected)
				}
			}
		})
	}
}
