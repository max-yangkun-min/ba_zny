// Package agentboard reads the software-factory (Agent Board) tables that the
// Python server owns. Schema ownership stays with Alembic: this package only
// reads existing columns, never writes and never runs a migration.
package agentboard

import (
	"context"
	"database/sql"
	"fmt"
	"sort"
	"strings"
	"time"
)

// DoneAutoArchiveAfter mirrors _DONE_AUTO_ARCHIVE_AFTER in
// host/agent_board/store.py. Python moves a done task to archive the next time
// the project's task list is read; this package only reads, so it counts such a
// task as archive without writing it back. The two numbers must stay equal, or
// the project list and the project page disagree about the same task.
const DoneAutoArchiveAfter = 48 * time.Hour

// ProjectTaskSummary is the number of tasks in each board column of one
// project.
type ProjectTaskSummary struct {
	ProjectID int64 `json:"project_id"`
	Todo      int   `json:"todo"`
	Running   int   `json:"running"`
	Review    int   `json:"review"`
	Done      int   `json:"done"`
	Archive   int   `json:"archive"`
}

type Store struct {
	DB         *sql.DB
	PostgreSQL bool
}

func NewStore(database *sql.DB, postgres bool) *Store {
	return &Store{DB: database, PostgreSQL: postgres}
}

// taskSummaryQuery follows AgentBoardStore.list_for_member: a project is
// visible to every member (the owner is a member row too), and task containers
// (owner_session_id set) are not software-factory projects. The LEFT JOIN keeps
// projects without tasks, so the caller sees zeros instead of a missing entry.
//
// Non-done rows are grouped in SQL. Done rows keep their updated_at so the
// auto-archive rule can be applied in Go: the column is ISO text written by
// Python, and comparing it as a string in SQL would depend on every writer
// using the same format.
const taskSummaryQuery = `SELECT p.id, t.status,
	CASE WHEN t.status IN ('done','completed') THEN t.updated_at END,
	COUNT(t.id)
FROM agent_board_project_member m
JOIN agent_board_project p ON p.id = m.project_id
LEFT JOIN agent_board_task t ON t.project_id = p.id
WHERE m.user_id = ? AND p.owner_session_id IS NULL
GROUP BY p.id, t.status, CASE WHEN t.status IN ('done','completed') THEN t.updated_at END`

// TaskSummaries returns the task counts of every project visible to userID,
// ordered by project id. now decides which done tasks count as archive.
func (s *Store) TaskSummaries(ctx context.Context, userID string, now time.Time) ([]ProjectTaskSummary, error) {
	rows, err := s.DB.QueryContext(ctx, s.query(taskSummaryQuery), userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	byProject := map[int64]*ProjectTaskSummary{}
	threshold := now.Add(-DoneAutoArchiveAfter)
	for rows.Next() {
		var (
			projectID int64
			status    sql.NullString
			doneAt    sql.NullString
			count     int
		)
		if err := rows.Scan(&projectID, &status, &doneAt, &count); err != nil {
			return nil, err
		}
		summary := byProject[projectID]
		if summary == nil {
			summary = &ProjectTaskSummary{ProjectID: projectID}
			byProject[projectID] = summary
		}
		if count == 0 || !status.Valid {
			continue
		}
		column := boardColumn(status.String)
		if column == "done" && doneAt.Valid {
			if updatedAt, ok := parseISOTime(doneAt.String); ok && !updatedAt.After(threshold) {
				column = "archive"
			}
		}
		switch column {
		case "running":
			summary.Running += count
		case "review":
			summary.Review += count
		case "done":
			summary.Done += count
		case "archive":
			summary.Archive += count
		default:
			summary.Todo += count
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	result := make([]ProjectTaskSummary, 0, len(byProject))
	for _, summary := range byProject {
		result = append(result, *summary)
	}
	sort.Slice(result, func(i, j int) bool { return result[i].ProjectID < result[j].ProjectID })
	return result, nil
}

// boardColumn mirrors AgentBoardTaskStatus.from_db, including the legacy
// spellings. An unknown value counts as todo, which is what the Web task
// summary already does with such a task.
func boardColumn(status string) string {
	switch status {
	case "running", "in_progress":
		return "running"
	case "review", "in_review":
		return "review"
	case "done", "completed":
		return "done"
	case "archive", "archived":
		return "archive"
	default:
		return "todo"
	}
}

// isoLayouts cover what Python's datetime.fromisoformat accepts in practice
// for this column: Python writes datetime.now(timezone.utc).isoformat(), and
// older rows may lack the offset or use a space separator.
var isoLayouts = []string{
	time.RFC3339Nano,
	"2006-01-02T15:04:05.999999999",
	"2006-01-02 15:04:05.999999999Z07:00",
	"2006-01-02 15:04:05.999999999",
	"2006-01-02",
}

// parseISOTime follows _parse_iso_datetime: a value without an offset is UTC,
// and an unparseable value is reported as missing (the task is then never
// auto-archived).
func parseISOTime(value string) (time.Time, bool) {
	value = strings.TrimSpace(value)
	for _, layout := range isoLayouts {
		if parsed, err := time.Parse(layout, value); err == nil {
			return parsed.UTC(), true
		}
	}
	return time.Time{}, false
}

// query rewrites "?" placeholders to $N on PostgreSQL, matching the users and
// userprefs stores.
func (s *Store) query(q string) string {
	if !s.PostgreSQL {
		return q
	}
	n := 0
	var out strings.Builder
	for _, r := range q {
		if r == '?' {
			n++
			fmt.Fprintf(&out, "$%d", n)
		} else {
			out.WriteRune(r)
		}
	}
	return out.String()
}
