package sessions

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
)

// IsProjectSession reports whether a session has an Agent Board association.
// Missing board tables are treated as an unlinked legacy session.
func (r *Reader) IsProjectSession(ctx context.Context, sessionID string) (bool, error) {
	if r == nil || r.db == nil {
		return false, nil
	}
	var marker string
	err := r.db.QueryRowContext(ctx,
		`SELECT session_id FROM agent_board_session WHERE session_id=`+r.bind(1)+` LIMIT 1`, sessionID).Scan(&marker)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) || isMissingRelation(err) || isMissingColumn(err) {
			return false, nil
		}
		return false, err
	}
	return marker != "", nil
}

// ExecutionWorkspace returns the runtime-visible workspace of the current
// task execution associated with a session.  It is intentionally separate
// from ProjectWorkspace: callers that need to reproduce SessionManager's
// complete precedence order must be able to distinguish an execution
// workspace from the project's durable root.
func (r *Reader) ExecutionWorkspace(ctx context.Context, sessionID string) (string, error) {
	if r == nil || r.db == nil {
		return "", nil
	}
	return r.taskExecutionWorkspace(ctx, sessionID)
}

// ProjectRootWorkspace returns the durable workspace configured for the
// Agent Board project linked to a session.  It deliberately does not inspect
// task execution rows; SessionManager applies execution -> session path ->
// project root precedence at its caller.
func (r *Reader) ProjectRootWorkspace(ctx context.Context, sessionID string) (string, error) {
	if r == nil || r.db == nil {
		return "", nil
	}

	var path sql.NullString
	err := r.db.QueryRowContext(ctx,
		`SELECT p.workspace_path FROM agent_board_session bs JOIN agent_board_project p ON p.id=bs.project_id WHERE bs.session_id=`+r.bind(1),
		sessionID,
	).Scan(&path)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) || isMissingRelation(err) || isMissingColumn(err) {
			return "", nil
		}
		return "", err
	}
	if !path.Valid {
		return "", nil
	}
	return path.String, nil
}

// ProjectWorkspace returns the authoritative runtime-visible workspace for a
// session linked to Agent Board.  Task execution workspaces take precedence
// over the project root, matching the Python SessionManager resolver.  A
// missing optional Agent Board table is treated as an unlinked legacy session.
// New server-side file/export callers should use ExecutionWorkspace and
// ProjectRootWorkspace when they also need to account for a persisted session
// workspace path between those two values.
func (r *Reader) ProjectWorkspace(ctx context.Context, sessionID string) (string, error) {
	if path, err := r.ExecutionWorkspace(ctx, sessionID); err != nil {
		return "", err
	} else if path != "" {
		return path, nil
	}
	return r.ProjectRootWorkspace(ctx, sessionID)
}

// ProjectWorkspaces resolves the same precedence as ProjectWorkspace for a page.
func (r *Reader) ProjectWorkspaces(ctx context.Context, ids []string) (map[string]string, error) {
	paths := make(map[string]string, len(ids))
	if len(ids) == 0 {
		return paths, nil
	}
	args := make([]any, len(ids))
	binds := make([]string, len(ids))
	for i, id := range ids {
		args[i], binds[i] = id, r.bind(i+1)
	}
	in := "(" + strings.Join(binds, ",") + ")"
	// Keep each source independent so a deployment without an optional
	// table or column can still use the other workspace sources.
	queries := []string{
		`SELECT s.id, (SELECT execution_json FROM agent_board_task_run WHERE session_id=s.id ORDER BY id DESC LIMIT 1)
		  FROM sessions s WHERE s.id IN ` + in,
		`SELECT s.id, (SELECT execution_json FROM agent_board_task WHERE session_id=s.id ORDER BY id DESC LIMIT 1)
		  FROM sessions s WHERE s.id IN ` + in,
		`SELECT bs.session_id, (SELECT r.execution_json FROM agent_board_task_run r JOIN agent_board_task t ON t.id=r.task_id
		  WHERE r.task_id=bs.board_task_id ORDER BY CASE WHEN t.active_run_id=r.id THEN 0 ELSE 1 END, r.generation DESC, r.id DESC LIMIT 1)
		  FROM agent_board_session bs WHERE bs.session_id IN ` + in,
		`SELECT bs.session_id, p.workspace_path FROM agent_board_session bs JOIN agent_board_project p ON p.id=bs.project_id
		  WHERE bs.session_id IN ` + in,
	}
	for i, query := range queries {
		rows, err := r.db.QueryContext(ctx, query, args...)
		if i == 2 && isMissingColumn(err) {
			rows, err = r.db.QueryContext(ctx, `SELECT bs.session_id, (SELECT execution_json FROM agent_board_task_run
			  WHERE task_id=bs.board_task_id ORDER BY generation DESC, id DESC LIMIT 1)
			  FROM agent_board_session bs WHERE bs.session_id IN `+in, args...)
		}
		if isMissingRelation(err) || isMissingColumn(err) {
			continue
		}
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var id string
			var value sql.NullString
			if err := rows.Scan(&id, &value); err != nil {
				rows.Close()
				return nil, err
			}
			if paths[id] != "" || !value.Valid {
				continue
			}
			path := value.String
			if i < len(queries)-1 {
				path = executionWorkspace(path)
			}
			if strings.TrimSpace(path) != "" {
				paths[id] = path
			}
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return nil, err
		}
	}
	return paths, nil
}

func (r *Reader) taskExecutionWorkspace(ctx context.Context, sessionID string) (string, error) {
	var sessionRunExecution sql.NullString
	err := r.db.QueryRowContext(ctx,
		`SELECT execution_json FROM agent_board_task_run WHERE session_id=`+r.bind(1)+` ORDER BY id DESC LIMIT 1`,
		sessionID,
	).Scan(&sessionRunExecution)
	if err == nil && sessionRunExecution.Valid {
		if path := executionWorkspace(sessionRunExecution.String); path != "" {
			return path, nil
		}
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) && !isMissingRelation(err) && !isMissingColumn(err) {
		return "", err
	}

	var execution sql.NullString
	err = r.db.QueryRowContext(ctx,
		`SELECT execution_json FROM agent_board_task WHERE session_id=`+r.bind(1)+` ORDER BY id DESC LIMIT 1`,
		sessionID,
	).Scan(&execution)
	if err == nil {
		if execution.Valid {
			if path := executionWorkspace(execution.String); path != "" {
				return path, nil
			}
		}
	} else if !errors.Is(err, sql.ErrNoRows) && !isMissingRelation(err) && !isMissingColumn(err) {
		return "", err
	}

	var taskID sql.NullInt64
	err = r.db.QueryRowContext(ctx,
		`SELECT board_task_id FROM agent_board_session WHERE session_id=`+r.bind(1),
		sessionID,
	).Scan(&taskID)
	if err != nil && !errors.Is(err, sql.ErrNoRows) && !isMissingRelation(err) && !isMissingColumn(err) {
		return "", err
	}
	if !taskID.Valid {
		return "", nil
	}

	var runExecution sql.NullString
	err = r.db.QueryRowContext(ctx,
		`SELECT r.execution_json FROM agent_board_task_run r JOIN agent_board_task t ON t.id=r.task_id WHERE r.task_id=`+r.bind(1)+` ORDER BY CASE WHEN t.active_run_id=r.id THEN 0 ELSE 1 END, r.generation DESC, r.id DESC LIMIT 1`,
		taskID.Int64,
	).Scan(&runExecution)
	if err != nil && isMissingColumn(err) {
		err = r.db.QueryRowContext(ctx,
			`SELECT execution_json FROM agent_board_task_run WHERE task_id=`+r.bind(1)+` ORDER BY generation DESC, id DESC LIMIT 1`,
			taskID.Int64,
		).Scan(&runExecution)
	}
	if err == nil && runExecution.Valid {
		if path := executionWorkspace(runExecution.String); path != "" {
			return path, nil
		}
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) && !isMissingRelation(err) && !isMissingColumn(err) {
		return "", err
	}
	return "", nil
}

func executionWorkspace(raw string) string {
	if strings.TrimSpace(raw) == "" {
		return ""
	}
	var execution struct {
		WorkspacePath string `json:"workspace_path"`
	}
	if json.Unmarshal([]byte(raw), &execution) != nil {
		return ""
	}
	return strings.TrimSpace(execution.WorkspacePath)
}

// BizRoleWhitelist returns nil when no whitelist has been configured.  The
// Python UserDB uses the same nil value for an empty table (the public update
// API deletes all rows to restore the default-all behavior), so an empty query
// result must not become a restrictive empty list in the response projection.
func (r *Reader) BizRoleWhitelist(ctx context.Context, userID, solutionID string) ([]string, error) {
	if r == nil || r.db == nil {
		return nil, nil
	}
	rows, err := r.db.QueryContext(ctx,
		`SELECT biz_role_id FROM user_biz_role_whitelist WHERE user_id=`+r.bind(1)+` AND solution_id=`+r.bind(2)+` ORDER BY biz_role_id`,
		userID, solutionID,
	)
	if err != nil {
		if isMissingRelation(err) || isMissingColumn(err) {
			return nil, nil
		}
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, strings.TrimSpace(id))
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(ids) == 0 {
		return nil, nil
	}
	return ids, nil
}

// IsSessionOwner is the write/payload ownership predicate. Error hiding belongs
// to the transport adapter, and sharing or project membership cannot grant it.
func IsSessionOwner(owner *string, userID string) bool {
	return owner != nil && *owner == userID
}

// IsOwnerOrShared is the legacy extra-info ACL and the detail read fast path.
// Ordinary detail may additionally query project access; list filtering does not.
func IsOwnerOrShared(owner *string, shared bool, userID string) bool {
	return IsSessionOwner(owner, userID) || shared
}

// Readable is the detail endpoint's access predicate: owner, explicitly
// shared session, or membership in the linked Agent Board project.  Sharing
// and membership are deliberately not used by the general list query.
func (r *Reader) Readable(ctx context.Context, id, userID string) (bool, error) {
	x, err := r.Get(ctx, id)
	if err != nil || x == nil {
		return false, err
	}
	if x.SubagentReadonly {
		return IsSessionOwner(x.UserID, userID), nil
	}
	if IsOwnerOrShared(x.UserID, x.Shared, userID) {
		return true, nil
	}
	var ownerCount int
	err = r.db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM agent_board_session bs JOIN agent_board_project p ON p.id=bs.project_id WHERE bs.session_id=`+r.bind(1)+` AND p.user_id=`+r.bind(2),
		id, userID,
	).Scan(&ownerCount)
	if err == nil && ownerCount > 0 {
		return true, nil
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) && !isMissingRelation(err) && !isMissingColumn(err) {
		return false, err
	}
	var n int
	err = r.db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM agent_board_session bs JOIN agent_board_project_member bm ON bm.project_id=bs.project_id WHERE bs.session_id=`+r.bind(1)+` AND bm.user_id=`+r.bind(2),
		id, userID,
	).Scan(&n)
	if err != nil {
		if isMissingRelation(err) {
			return false, nil
		}
		return false, err
	}
	return n > 0, nil
}

// UserPorts returns the current user's host/container port block.  The
// migration stores identical values for both sides of the mapping.
func (r *Reader) UserPorts(ctx context.Context, userID string) ([][2]int, error) {
	if r == nil || r.db == nil {
		return nil, nil
	}
	hostID := currentHostID()
	rows, err := r.db.QueryContext(ctx,
		`SELECT host_port FROM sandbox_port_pool WHERE host_id=`+r.bind(1)+` AND user_id=`+r.bind(2)+` ORDER BY host_port`,
		hostID, userID,
	)
	if err != nil && isMissingColumn(err) {
		rows, err = r.db.QueryContext(ctx,
			`SELECT host_port FROM sandbox_port_pool WHERE user_id=`+r.bind(1)+` ORDER BY host_port`,
			userID,
		)
	}
	if err != nil {
		if isMissingRelation(err) {
			return nil, nil
		}
		return nil, err
	}
	defer rows.Close()
	var out [][2]int
	for rows.Next() {
		var port int
		if err := rows.Scan(&port); err != nil {
			return nil, err
		}
		out = append(out, [2]int{port, port})
	}
	return out, rows.Err()
}

// AppDevPreview resolves only an active lease for this host/user and either
// the session or its linked project.  Missing leases are normal; other DB
// errors are returned so a broken preview store is not silently presented as
// a working session with no preview.
func (r *Reader) AppDevPreview(ctx context.Context, sessionID, userID string) (string, error) {
	if r == nil || r.db == nil {
		return "", nil
	}
	scopeKind, scopeID := "session", sessionID
	var projectID sql.NullInt64
	err := r.db.QueryRowContext(ctx,
		`SELECT project_id FROM agent_board_session WHERE session_id=`+r.bind(1)+` LIMIT 1`,
		sessionID,
	).Scan(&projectID)
	if err == nil && projectID.Valid {
		scopeKind, scopeID = "project", strconv.FormatInt(projectID.Int64, 10)
	} else if err != nil && !errors.Is(err, sql.ErrNoRows) && !isMissingRelation(err) && !isMissingColumn(err) {
		return "", err
	}

	var port int
	var path sql.NullString
	q := `SELECT host_port, preview_path FROM app_dev_port_lease WHERE host_id=` + r.bind(1) +
		` AND runtime_user_id=` + r.bind(2) + ` AND scope_kind=` + r.bind(3) +
		` AND scope_id=` + r.bind(4) + ` AND preview_path IS NOT NULL` +
		` ORDER BY updated_at DESC LIMIT 1`
	if err := r.db.QueryRowContext(ctx, q, currentHostID(), userID, scopeKind, scopeID).Scan(&port, &path); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return "", nil
		}
		if isMissingRelation(err) || isMissingColumn(err) {
			return "", nil
		}
		return "", err
	}
	if !path.Valid {
		return "", nil
	}
	previewPath := path.String
	if previewPath == "" {
		previewPath = "/"
	}
	if scheme, domain := appDomainConfig(); domain != "" {
		return fmt.Sprintf("%s://%d-%s-test.%s%s", scheme, port, sessionID, domain, previewPath), nil
	}
	return fmt.Sprintf("http://{HOST}:%d%s", port, previewPath), nil
}

func isMissingRelation(err error) bool {
	if err == nil {
		return false
	}
	message := strings.ToLower(err.Error())
	return strings.Contains(message, "no such table") ||
		strings.Contains(message, "does not exist") ||
		strings.Contains(message, "undefined table")
}

func isMissingColumn(err error) bool {
	if err == nil {
		return false
	}
	message := strings.ToLower(err.Error())
	return strings.Contains(message, "no such column") ||
		strings.Contains(message, "undefined column") ||
		(strings.Contains(message, "column") && strings.Contains(message, "does not exist"))
}

func currentHostID() string {
	if value := strings.TrimSpace(os.Getenv("BLADE_AGENT_HOST_ID")); value != "" {
		return value
	}
	if value, err := os.Hostname(); err == nil && strings.TrimSpace(value) != "" {
		return value
	}
	return "unknown"
}

func appDomainConfig() (string, string) {
	raw := strings.TrimSpace(os.Getenv("BLADE_APP_DOMAIN"))
	if raw == "" {
		return "", ""
	}
	raw = strings.TrimRight(raw, "/")
	scheme := "http"
	host := raw
	if strings.Contains(raw, "://") {
		u, err := url.Parse(raw)
		if err != nil || u.User != nil || u.Host == "" || u.Path != "" || u.RawQuery != "" || u.Fragment != "" || (u.Scheme != "http" && u.Scheme != "https") {
			return "", ""
		}
		scheme, host = u.Scheme, u.Host
	} else {
		u, err := url.Parse("//" + raw)
		if err != nil || u.Host == "" || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
			return "", ""
		}
		host = u.Host
	}
	host = strings.TrimSuffix(strings.ToLower(host), "/")
	if !regexp.MustCompile(`^[a-z0-9.-]+(?::[0-9]{1,5})?$`).MatchString(host) {
		return "", ""
	}
	if colon := strings.LastIndex(host, ":"); colon >= 0 {
		port, err := strconv.Atoi(host[colon+1:])
		if err != nil || port < 1 || port > 65535 {
			return "", ""
		}
	}
	return scheme, host
}

// ScheduledTaskID identifies task-owned sessions for all ordinary consumers.
func (r *Reader) ScheduledTaskID(ctx context.Context, sessionID string) (string, error) {
	var task string
	err := r.db.QueryRowContext(ctx, `SELECT task_id FROM scheduled_task_sessions WHERE session_id=`+r.bind(1), sessionID).Scan(&task)
	if errors.Is(err, sql.ErrNoRows) || isMissingRelation(err) {
		return "", nil
	}
	return task, err
}
