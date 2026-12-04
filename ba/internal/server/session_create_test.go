package server

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/userhome"
)

func TestAnonymousSessionCreateReclaimsOnlyIdleSessions(t *testing.T) {
	for _, tc := range []struct {
		name    string
		running int
		fail    bool
	}{
		{name: "oldest"},
		{name: "skip_running", running: 2},
		{name: "all_running", running: 6},
		{name: "failed_teardown", fail: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, writes := finalizationFixture(t)
			for _, query := range []string{
				"ALTER TABLE sessions ADD COLUMN created_at TEXT",
				"CREATE TABLE anonymous_sessions(session_id TEXT PRIMARY KEY, created_by TEXT)",
				"CREATE TABLE session_extra_info(session_id TEXT PRIMARY KEY)",
				"CREATE TABLE session_computers(session_id TEXT PRIMARY KEY)",
			} {
				if _, err := c.DB.Exec(query); err != nil {
					t.Fatal(err)
				}
			}
			ids := make([]string, 6)
			for i := range ids {
				id := fmt.Sprintf("00000000-0000-4000-8000-%012d", i+1)
				ids[i] = id
				status := "created"
				if i < tc.running {
					status = "running"
				}
				if _, err := c.DB.Exec("INSERT INTO sessions(id,user_id,status,created_at) VALUES($1,$2,$3,$4)", id, "anonymous-"+id, status, fmt.Sprint(i)); err != nil {
					t.Fatal(err)
				}
				if _, err := c.DB.Exec("INSERT INTO anonymous_sessions VALUES($1,'creator')", id); err != nil {
					t.Fatal(err)
				}
				if err := os.MkdirAll(filepath.Join(c.Workspace, id, ".blade", "history"), 0700); err != nil {
					t.Fatal(err)
				}
			}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				http.Error(w, "teardown failure", http.StatusBadGateway)
			}))
			defer server.Close()
			python, err := serverapi.New(server.URL, make([]byte, 32))
			if err != nil {
				t.Fatal(err)
			}
			homes, err := userhome.New(userhome.Options{Workspace: c.Workspace})
			if err != nil {
				t.Fatal(err)
			}
			handler := createSessionHandler{
				store: &createSessionStore{db: c.DB, workspace: c.Workspace, activity: writes.Queue},
				homes: homes, python: python, sandboxConfigured: tc.fail,
			}
			expectedError := ""
			if tc.fail {
				expectedError = "清理未完成"
			} else if tc.running == len(ids) {
				expectedError = "当前都在运行"
			}
			err = handler.makeAnonymousRoom(context.Background(), "creator")
			if expectedError == "" && err != nil || expectedError != "" && (err == nil || !strings.Contains(err.Error(), expectedError)) {
				t.Fatalf("error = %v; expected %q", err, expectedError)
			}
			for i, id := range ids {
				var exists bool
				if err := c.DB.QueryRow("SELECT EXISTS(SELECT 1 FROM sessions WHERE id=$1)", id).Scan(&exists); err != nil {
					t.Fatal(err)
				}
				if want := expectedError != "" || i != tc.running; exists != want {
					t.Errorf("session %s exists = %t, want %t", id, exists, want)
				}
			}
		})
	}
}
