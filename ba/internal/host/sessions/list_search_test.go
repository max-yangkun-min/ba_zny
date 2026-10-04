package sessions

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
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
		Name             string  `json:"name"`
		Query            string  `json:"q"`
		UserID           *string `json:"user_id"`
		TemplatePrefix   *string `json:"template_id_prefix"`
		Limit, Offset    int
		Rows             []map[string]any
		Histories        map[string]string
		HistoryTailBytes map[string]int `json:"history_tail_bytes"`
		Expected         struct {
			Total     int
			Truncated bool `json:"content_match_truncated"`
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
				}
				if _, err := db.Exec("INSERT INTO sessions("+sessionColumns+") VALUES("+strings.Join(holders, ",")+")", values...); err != nil {
					t.Fatal(err)
				}
			}
			workspace := t.TempDir()
			for id, content := range c.Histories {
				path := filepath.Join(workspace, id, ".blade", "history", "session.jsonl")
				if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, []byte(content+strings.Repeat("x", c.HistoryTailBytes[id])), 0600); err != nil {
					t.Fatal(err)
				}
			}
			result, err := NewReader(db, SQLite).SearchList(context.Background(), workspace, c.Query, ListOptions{UserID: c.UserID, TemplatePrefix: c.TemplatePrefix, Limit: c.Limit, Offset: c.Offset})
			if err != nil {
				t.Fatal(err)
			}
			if result.Total != c.Expected.Total || result.ContentMatchTruncated != c.Expected.Truncated || len(result.Hits) != len(c.Expected.Hits) {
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
