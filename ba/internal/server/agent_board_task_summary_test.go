package server

import (
	"database/sql"
	"net/http"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/agentboard"
	_ "modernc.org/sqlite"
)

func boardTaskSummaryFixture(t *testing.T) *agentboard.Store {
	t.Helper()
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	database.SetMaxOpenConns(1)
	t.Cleanup(func() { database.Close() })
	if _, err := database.Exec(`
		CREATE TABLE agent_board_project(id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, owner_session_id TEXT);
		CREATE TABLE agent_board_project_member(id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL, user_id TEXT NOT NULL);
		CREATE TABLE agent_board_task(id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL);
		INSERT INTO agent_board_project(id,user_id) VALUES (7,'u1');
		INSERT INTO agent_board_project_member(project_id,user_id) VALUES (7,'u1');
		INSERT INTO agent_board_task(project_id,status,updated_at) VALUES (7,'review','2999-01-01T00:00:00+00:00');
	`); err != nil {
		t.Fatal(err)
	}
	return agentboard.NewStore(database, false)
}

func TestBoardTaskSummaryHandler(t *testing.T) {
	store := boardTaskSummaryFixture(t)

	response := call(t, NewBoardTaskSummaryHandler(store, extraAuthClient(t, "u1")).Handler(),
		http.MethodGet, boardTaskSummaryPath, "", nil)
	want := `{"projects":[{"project_id":7,"todo":0,"running":0,"review":1,"done":0,"archive":0}]}`
	if response.Code != http.StatusOK || strings.TrimSpace(response.Body.String()) != want {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}

	// A user who belongs to no project gets an empty list, not null.
	empty := call(t, NewBoardTaskSummaryHandler(store, extraAuthClient(t, "u2")).Handler(),
		http.MethodGet, boardTaskSummaryPath, "", nil)
	if empty.Code != http.StatusOK || strings.TrimSpace(empty.Body.String()) != `{"projects":[]}` {
		t.Fatalf("status=%d body=%s", empty.Code, empty.Body.String())
	}

	rejected := call(t, NewBoardTaskSummaryHandler(store, rejectingAuthClient(t)).Handler(),
		http.MethodGet, boardTaskSummaryPath, "", nil)
	if rejected.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated status=%d body=%s", rejected.Code, rejected.Body.String())
	}
}
