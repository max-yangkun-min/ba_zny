package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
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
		Name          string
		Query         string `json:"q"`
		UserID        string `json:"user_id"`
		Limit, Offset int
		Rows          []map[string]any
		Documents     map[string]string
		DirtySession  string         `json:"dirty_session"`
		Expected      map[string]any `json:"expected_response"`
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
					// The column is NOT NULL, and a fixture row describes a
					// sandbox session unless it says otherwise.
					if col == "runtime_kind" && values[i] == nil {
						values[i] = "sandbox"
					}
				}
				if _, err := db.Exec("INSERT INTO sessions("+strings.Join(columns, ",")+") VALUES("+strings.Join(holders, ",")+")", values...); err != nil {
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
			handler := NewSessionHandler(db, sessionHandlerAuth(t, c.UserID), t.TempDir())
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
