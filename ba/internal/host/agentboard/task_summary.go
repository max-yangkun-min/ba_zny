package agentboard

import (
	"context"
	"database/sql"
	"fmt"
	"sort"
	"strings"
)

// ProjectTaskSummary is the number of tasks in each board column of one
// project.
type ProjectTaskSummary struct {
	ProjectID int64 `json:"project_id"`
	Todo      int   `json:"todo"`
	Running   int   `json:"running"`
	Ended     int   `json:"ended"`
	Archive   int   `json:"archive"`
}

type Store struct {
	DB         *sql.DB
	PostgreSQL bool
}

func NewStore(database *sql.DB, postgres bool) *Store {
	return &Store{DB: database, PostgreSQL: postgres}
}

const taskSummaryQuery = `SELECT p.id, t.status, COUNT(t.id)
FROM agent_board_project_member m
JOIN agent_board_project p ON p.id = m.project_id
LEFT JOIN agent_board_task t ON t.project_id = p.id
WHERE m.user_id = ? AND p.owner_session_id IS NULL
GROUP BY p.id, t.status`

// TaskSummaries returns the task counts of every project visible to userID,
// ordered by project id.
func (s *Store) TaskSummaries(ctx context.Context, userID string) ([]ProjectTaskSummary, error) {
	rows, err := s.DB.QueryContext(ctx, s.query(taskSummaryQuery), userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	byProject := map[int64]*ProjectTaskSummary{}
	for rows.Next() {
		var (
			projectID int64
			status    sql.NullString
			count     int
		)
		if err := rows.Scan(&projectID, &status, &count); err != nil {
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
		switch boardColumn(status.String) {
		case "running":
			summary.Running += count
		case "ended":
			summary.Ended += count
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

func boardColumn(status string) string {
	switch status {
	case "running", "in_progress":
		return "running"
	case "ended", "review", "in_review":
		return "ended"
	case "archive", "archived", "done", "completed":
		return "archive"
	default:
		return "todo"
	}
}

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
