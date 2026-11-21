package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestSessionListSearchPythonResponseFixture(t *testing.T) {
	data, err := os.ReadFile("testdata/session_list_search.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name             string
		Query            string `json:"q"`
		UserID           string `json:"user_id"`
		Limit, Offset    int
		Rows             []map[string]any
		Histories        map[string]string
		HistoryTailBytes map[string]int `json:"history_tail_bytes"`
		Expected         map[string]any `json:"expected_response"`
	}
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		// The historical fixture predates the restored nullable SDK field.
		for _, item := range c.Expected["items"].([]any) {
			item.(map[string]any)["template_id"] = nil
		}
		t.Run(c.Name, func(t *testing.T) {
			db := sessionHandlerDB(t)
			if _, err := db.Exec("DELETE FROM sessions"); err != nil {
				t.Fatal(err)
			}
			cols, err := db.Query("PRAGMA table_info(sessions)")
			if err != nil {
				t.Fatal(err)
			}
			columns := []string{}
			for cols.Next() {
				var cid, nonnull, key int
				var name, kind string
				var defaultValue any
				if err := cols.Scan(&cid, &name, &kind, &nonnull, &defaultValue, &key); err != nil {
					t.Fatal(err)
				}
				columns = append(columns, name)
			}
			cols.Close()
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
				}
				if _, err := db.Exec("INSERT INTO sessions("+strings.Join(columns, ",")+") VALUES("+strings.Join(holders, ",")+")", values...); err != nil {
					t.Fatal(err)
				}
			}
			root := t.TempDir()
			for id, content := range c.Histories {
				path := filepath.Join(root, id, ".blade", "history", "session.jsonl")
				if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, []byte(content+strings.Repeat("x", c.HistoryTailBytes[id])), 0600); err != nil {
					t.Fatal(err)
				}
			}
			handler := NewSessionHandler(db, sessionHandlerAuth(t, c.UserID), root)
			query := url.Values{"q": {c.Query}, "limit": {fmt.Sprint(c.Limit)}, "offset": {fmt.Sprint(c.Offset)}}
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/sessions?"+query.Encode(), nil))
			if response.Code != 200 {
				t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
			}
			var result map[string]any
			if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(result, c.Expected) {
				actual, _ := json.Marshal(result)
				expected, _ := json.Marshal(c.Expected)
				t.Fatalf("actual=%s\nexpected=%s", actual, expected)
			}
		})
	}
}
