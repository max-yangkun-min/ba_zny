package agentboard

import (
	"context"
	"database/sql"
	"reflect"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

// fixture creates the Alembic-owned columns this package reads. Only one
// connection is allowed because a modernc ":memory:" database is per-connection.
func fixture(t *testing.T) *sql.DB {
	t.Helper()
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	database.SetMaxOpenConns(1)
	t.Cleanup(func() { database.Close() })
	if _, err := database.Exec(`
		CREATE TABLE agent_board_project(id INTEGER PRIMARY KEY, user_id TEXT NOT NULL,
			owner_session_id TEXT);
		CREATE TABLE agent_board_project_member(id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL,
			user_id TEXT NOT NULL, UNIQUE(project_id, user_id));
		CREATE TABLE agent_board_task(id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL,
			status TEXT NOT NULL, updated_at TEXT NOT NULL);
	`); err != nil {
		t.Fatal(err)
	}
	return database
}

func mustExec(t *testing.T, database *sql.DB, query string, args ...any) {
	t.Helper()
	if _, err := database.Exec(query, args...); err != nil {
		t.Fatal(err)
	}
}

func addProject(t *testing.T, database *sql.DB, id int, owner string, container bool, members ...string) {
	t.Helper()
	var ownerSession any
	if container {
		ownerSession = "session-container"
	}
	mustExec(t, database, `INSERT INTO agent_board_project(id,user_id,owner_session_id) VALUES(?,?,?)`, id, owner, ownerSession)
	for _, member := range append([]string{owner}, members...) {
		mustExec(t, database, `INSERT INTO agent_board_project_member(project_id,user_id) VALUES(?,?)`, id, member)
	}
}

func addTask(t *testing.T, database *sql.DB, projectID int, status, updatedAt string) {
	t.Helper()
	mustExec(t, database, `INSERT INTO agent_board_task(project_id,status,updated_at) VALUES(?,?,?)`, projectID, status, updatedAt)
}

func TestTaskSummariesFollowMembershipAndSkipContainers(t *testing.T) {
	database := fixture(t)
	now := time.Date(2026, 9, 25, 12, 0, 0, 0, time.UTC)
	recent := now.Add(-time.Hour).Format(time.RFC3339Nano)
	addProject(t, database, 1, "alice", false)        // own project
	addProject(t, database, 2, "bob", false, "alice") // alice collaborates
	addProject(t, database, 3, "bob", false)          // alice is not a member
	addProject(t, database, 4, "alice", true)         // task container, not a project
	addProject(t, database, 5, "alice", false)        // no tasks at all
	addTask(t, database, 1, "running", recent)
	addTask(t, database, 1, "review", recent)
	addTask(t, database, 2, "todo", recent)
	addTask(t, database, 3, "review", recent)
	addTask(t, database, 4, "running", recent)

	got, err := NewStore(database, false).TaskSummaries(context.Background(), "alice", now)
	if err != nil {
		t.Fatal(err)
	}
	want := []ProjectTaskSummary{
		{ProjectID: 1, Running: 1, Review: 1},
		{ProjectID: 2, Todo: 1},
		{ProjectID: 5},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("summaries = %+v, want %+v", got, want)
	}

	none, err := NewStore(database, false).TaskSummaries(context.Background(), "nobody", now)
	if err != nil || len(none) != 0 {
		t.Fatalf("stranger summaries = %+v err=%v", none, err)
	}
}

// Python archives a done task on the next list read once it is two days old;
// the summary must already count it as archive, and must map legacy spellings
// the way AgentBoardTaskStatus.from_db does.
func TestTaskSummariesMatchPythonStatusRules(t *testing.T) {
	database := fixture(t)
	now := time.Date(2026, 9, 25, 12, 0, 0, 0, time.UTC)
	addProject(t, database, 1, "alice", false)
	addTask(t, database, 1, "done", now.Add(-time.Hour).Format(time.RFC3339Nano))
	addTask(t, database, 1, "done", "2026-09-23T12:00:00.000001+00:00")      // just under 48h: done
	addTask(t, database, 1, "done", "2026-09-23T12:00:00+00:00")             // exactly 48h: archive
	addTask(t, database, 1, "completed", "2026-09-20T08:00:00.123456+08:00") // legacy, old: archive
	addTask(t, database, 1, "done", "2026-09-20 08:00:00")                   // no offset is UTC: archive
	addTask(t, database, 1, "done", "not a timestamp")                       // unparseable: never archived
	addTask(t, database, 1, "archived", "2026-09-25T00:00:00+00:00")
	addTask(t, database, 1, "in_progress", "2026-09-25T00:00:00+00:00")
	addTask(t, database, 1, "in_review", "2026-09-25T00:00:00+00:00")
	addTask(t, database, 1, "unassigned", "2026-09-25T00:00:00+00:00")
	addTask(t, database, 1, "not_started", "2026-09-25T00:00:00+00:00")

	got, err := NewStore(database, false).TaskSummaries(context.Background(), "alice", now)
	if err != nil {
		t.Fatal(err)
	}
	want := []ProjectTaskSummary{{ProjectID: 1, Todo: 2, Running: 1, Review: 1, Done: 3, Archive: 4}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("summaries = %+v, want %+v", got, want)
	}
}
