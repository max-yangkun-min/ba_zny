package agentboard

import (
	"context"
	"database/sql"
	"encoding/json"
	"strconv"
	"strings"
)

// ProjectSession is a project link enriched with the linked conversation's
// current display fields. A deleted conversation can leave its link behind.
type ProjectSession struct {
	ID                       int64   `json:"id"`
	ProjectID                int64   `json:"project_id"`
	SessionID                string  `json:"session_id"`
	SessionType              string  `json:"session_type"`
	Label                    string  `json:"label"`
	SolutionID               string  `json:"solution_id"`
	BizRoleID                string  `json:"biz_role_id"`
	CreatedAt                string  `json:"created_at"`
	BoardTaskID              *int64  `json:"board_task_id"`
	BoardTaskOriginSessionID *string `json:"board_task_origin_session_id"`
	WorkspacePath            *string `json:"workspace_path"`
	WorkspaceMode            string  `json:"workspace_mode"`
	IsHeadless               bool    `json:"is_headless"`
	OwnerUserID              *string `json:"owner_user_id"`
	OwnerUsername            *string `json:"owner_username"`
	OwnerDisplayName         *string `json:"owner_display_name"`
}

// ListProjectSessions reads the links for a project already authorized by
// GetForMember. The latest task linked by session_id matches Python's
// get_task_by_session. Historical runs and tasks linked only by ID do not
// supply this endpoint's workspace path.
func (s *Store) ListProjectSessions(ctx context.Context, project Project) ([]ProjectSession, error) {
	rows, err := s.DB.QueryContext(ctx, s.query(`
		WITH links AS (
			SELECT * FROM agent_board_session WHERE project_id = ?
		), latest_tasks AS (
			SELECT t.session_id, max(t.id) AS id
			FROM agent_board_task t JOIN links l ON l.session_id = t.session_id
			GROUP BY t.session_id
		)
		SELECT l.id, l.project_id, l.session_id, l.session_type, l.label,
			l.solution_id, l.biz_role_id, l.created_at, l.board_task_id, l.board_task_origin_session_id,
			c.id, c.intent, c.workspace_path, c.is_headless, c.user_id,
			u.username, u.display_name, t.execution_json
		FROM links l
		LEFT JOIN sessions c ON c.id = l.session_id
		LEFT JOIN users u ON u.id = c.user_id
		LEFT JOIN latest_tasks lt ON lt.session_id = l.session_id
		LEFT JOIN agent_board_task t ON t.id = lt.id
		ORDER BY l.created_at ASC`), project.ID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	result := make([]ProjectSession, 0)
	worktreePrefix := "/root/.blade/worktrees/" + strconv.FormatInt(project.ID, 10) + "/sessions/"
	for rows.Next() {
		var link ProjectSession
		var conversation, intent, savedPath, execution sql.NullString
		var headless sql.NullBool
		if err := rows.Scan(&link.ID, &link.ProjectID, &link.SessionID, &link.SessionType, &link.Label,
			&link.SolutionID, &link.BizRoleID, &link.CreatedAt, &link.BoardTaskID, &link.BoardTaskOriginSessionID,
			&conversation, &intent, &savedPath, &headless, &link.OwnerUserID,
			&link.OwnerUsername, &link.OwnerDisplayName, &execution); err != nil {
			return nil, err
		}
		if title := strings.TrimSpace(intent.String); title != "" {
			link.Label = title
		}
		link.IsHeadless = headless.Bool
		link.WorkspaceMode = "shared_workspace"
		if conversation.Valid {
			path := projectSessionWorkspace(link.SessionID, execution.String, savedPath.String, project.WorkspacePath)
			link.WorkspacePath = &path
			if strings.HasPrefix(path, worktreePrefix) {
				link.WorkspaceMode = "git_worktree"
			}
		}
		result = append(result, link)
	}
	return result, rows.Err()
}

func projectSessionWorkspace(sessionID, execution, savedPath, projectPath string) string {
	if execution != "" {
		var task *struct {
			WorkspacePath string `json:"workspace_path"`
		}
		if err := json.Unmarshal([]byte(execution), &task); err != nil || task == nil {
			// Python falls straight back to the project if its resolver fails.
			return projectPath
		}
		if task.WorkspacePath != "" {
			return task.WorkspacePath
		}
	}
	if savedPath != "" {
		return savedPath
	}
	if projectPath != "" {
		return projectPath
	}
	id := strings.Trim(strings.TrimSpace(sessionID), "/")
	if id == "" {
		id = "session"
	}
	return "/root/智能助手工作空间/" + id
}
