package agentboard

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"time"
)

// This file holds the read model behind the Agent Board HTTP routes that moved
// from Python to Go. Every query mirrors the corresponding method in
// host/agent_board/store.py field for field, because the response bytes are the
// contract the web client already consumes.

// Project is one agent_board_project row as the API renders it.
//
// Field order and JSON names mirror AgentBoardProject in
// host/agent_board/models.py. The two owner_* fields are not dataclass members:
// the list route adds them around asdict(), so they are omitempty and only the
// list handler fills them in.
type Project struct {
	ID             int64   `json:"id"`
	UserID         string  `json:"user_id"`
	Name           string  `json:"name"`
	Description    string  `json:"description"`
	WorkspacePath  string  `json:"workspace_path"`
	CreateMode     string  `json:"create_mode"`
	Status         string  `json:"status"`
	CreatedAt      string  `json:"created_at"`
	UpdatedAt      string  `json:"updated_at"`
	IsFavorite     bool    `json:"is_favorite"`
	OwnerSessionID *string `json:"owner_session_id"`
	// Owner display fields exist only on the list response. The Python list
	// route assigns both attributes after asdict(), so they are present there
	// and null when the user row is gone; every other route returns plain
	// asdict(project) and omits them entirely.
	//
	// One struct cannot express "present but null" and "absent" at once, which
	// is why the list handler marshals its own row type below instead of
	// toggling these tags.
	OwnerUsername    *string `json:"owner_username,omitempty"`
	OwnerDisplayName *string `json:"owner_display_name,omitempty"`
}

// ListRow is the list response shape: a Project plus the owner display fields,
// which are always present and null when the owner user row is gone.
//
// It is a named type rather than an anonymous one because the HTTP layer has to
// hand it to a JSON encoder, and because the two shapes have to stay visibly
// distinct: the non-list routes must never gain these keys.
type ListRow struct {
	Project
	OwnerUsername    *string `json:"owner_username"`
	OwnerDisplayName *string `json:"owner_display_name"`
}

// ListRows converts projects into list-response rows.
func ListRows(projects []Project) []ListRow {
	rows := make([]ListRow, 0, len(projects))
	for _, project := range projects {
		rows = append(rows, ListRow{
			Project:          project,
			OwnerUsername:    project.OwnerUsername,
			OwnerDisplayName: project.OwnerDisplayName,
		})
	}
	return rows
}

// Member is one agent_board_project_member row joined with users, matching
// _member_view in routes/agent_board.py.
type Member struct {
	UserID      string  `json:"user_id"`
	Role        string  `json:"role"`
	Username    string  `json:"username"`
	DisplayName *string `json:"display_name"`
	AvatarURL   *string `json:"avatar_url"`
	AddedAt     string  `json:"added_at"`
}

// Draft is one app-dev session that has not been turned into a project yet.
type Draft struct {
	SessionID   string `json:"session_id"`
	SessionType string `json:"session_type"`
	Label       string `json:"label"`
	BizRoleID   string `json:"biz_role_id"`
	CreatedAt   string `json:"created_at"`
}

// User is the slice of a users row the board renders. DisplayName is nullable
// because the column is; an empty string and NULL mean different things to the
// client.
type User struct {
	ID          string
	Username    string
	DisplayName sql.NullString
}

// projectSelect is the column list for a project joined with the caller's
// membership. Favourite lives on the member row — it is a per-member
// preference, not a project attribute.
const projectSelect = `SELECT p.id, p.user_id, p.name, p.description, p.workspace_path,
	p.create_mode, p.status, p.created_at, p.updated_at, m.is_favorite, p.owner_session_id
	FROM agent_board_project p
	JOIN agent_board_project_member m ON m.project_id = p.id`

// ListForMember returns the projects the user takes part in, ordered like
// list_for_member: most recently created first. Projects owned by a
// conversation are task containers, not factory projects, so they are excluded.
func (s *Store) ListForMember(ctx context.Context, userID string) ([]Project, error) {
	return s.queryProjects(ctx,
		projectSelect+` WHERE m.user_id = ? AND p.owner_session_id IS NULL ORDER BY p.created_at DESC`,
		userID)
}

// ListFavorites returns the user's favourited projects, most recently updated
// first (list_favorites_for_user).
func (s *Store) ListFavorites(ctx context.Context, userID string) ([]Project, error) {
	return s.queryProjects(ctx,
		projectSelect+` WHERE m.user_id = ? AND m.is_favorite = ? AND p.owner_session_id IS NULL
		ORDER BY p.updated_at DESC, p.created_at DESC`,
		userID, true)
}

// GetForMember returns the project when the user is a member of it, and nil
// otherwise. Membership is the only visibility rule (get_for_member).
func (s *Store) GetForMember(ctx context.Context, projectID int64, userID string) (*Project, error) {
	projects, err := s.queryProjects(ctx, projectSelect+` WHERE p.id = ? AND m.user_id = ?`, projectID, userID)
	if err != nil || len(projects) == 0 {
		return nil, err
	}
	return &projects[0], nil
}

// SetFavorite flips the per-member favourite flag and returns the refreshed
// project. A non-member gets nil, which the handler turns into the same 404 the
// Python route produced: the member row is the only place the flag lives, so
// there is nothing to update for someone who is not on the project.
func (s *Store) SetFavorite(ctx context.Context, projectID int64, userID string, favorite bool) (*Project, error) {
	if _, err := s.DB.ExecContext(ctx,
		s.query(`UPDATE agent_board_project_member SET is_favorite = ? WHERE project_id = ? AND user_id = ?`),
		favorite, projectID, userID); err != nil {
		return nil, err
	}
	return s.GetForMember(ctx, projectID, userID)
}

// ListMembers returns a project's members in the order they were added.
//
// username falls back to user_id when the user row is gone, exactly like
// _member_view.
func (s *Store) ListMembers(ctx context.Context, projectID int64) ([]Member, error) {
	rows, err := s.DB.QueryContext(ctx, s.query(`SELECT m.user_id, m.role,
		COALESCE(u.username, m.user_id), u.display_name, u.avatar_url, m.added_at
		FROM agent_board_project_member m
		LEFT JOIN users u ON u.id = m.user_id
		WHERE m.project_id = ?
		ORDER BY m.added_at ASC`), projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	members := make([]Member, 0)
	for rows.Next() {
		var (
			member      Member
			displayName sql.NullString
			avatarURL   sql.NullString
		)
		if err := rows.Scan(&member.UserID, &member.Role, &member.Username,
			&displayName, &avatarURL, &member.AddedAt); err != nil {
			return nil, err
		}
		member.DisplayName = nullableString(displayName)
		member.AvatarURL = nullableString(avatarURL)
		members = append(members, member)
	}
	return members, rows.Err()
}

// LookupUsers resolves the owner display fields of a project list in one query.
// The Python route called get_by_ids for exactly this reason; doing it per row
// would be one query per project on a page that is polled.
func (s *Store) LookupUsers(ctx context.Context, ids []string) (map[string]User, error) {
	users := make(map[string]User, len(ids))
	unique := make([]any, 0, len(ids))
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		unique = append(unique, id)
	}
	if len(unique) == 0 {
		return users, nil
	}
	placeholders := make([]string, len(unique))
	for i := range unique {
		placeholders[i] = "?"
	}
	rows, err := s.DB.QueryContext(ctx,
		s.query(`SELECT id, username, display_name FROM users WHERE id IN (`+strings.Join(placeholders, ",")+`)`),
		unique...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var user User
		if err := rows.Scan(&user.ID, &user.Username, &user.DisplayName); err != nil {
			return nil, err
		}
		users[user.ID] = user
	}
	return users, rows.Err()
}

// appDevSolutionIdentityJSON is the exact value host/solutions writes into
// sessions.solution_identity_json for the built-in app-dev solution.
//
// It is spelled out instead of being rebuilt from parts: the stored form comes
// from json.dumps(..., sort_keys=True, separators=(",", ":")) in
// host/solutions/identity.py, so the key order and the absence of spaces are
// the matching contract. Re-serialising would silently stop matching on the
// first formatting change on the Python side.
const appDevSolutionIdentityJSON = `{"solution_id":"app-dev","source_ref":{"name":"app-dev","source":"builtin"}}`

// UnnamedTitle mirrors UNNAMED_TITLE in routes/_agent_board_bootstrap.py.
const UnnamedTitle = "未命名"

// DefaultBizRoleID mirrors APP_DEV_DEFAULT_ROLE_ID in routes/agent_board.py.
const DefaultBizRoleID = "default"

// ListDrafts returns the app-dev sessions no project claims yet.
//
// Ordering matches _session_manager.index.list: pinned sessions first, then
// created_at DESC. created_at is a non-null TEXT column while is_pinned is a
// nullable BOOLEAN, so on SQLite each clause has its own sort class and the
// ORDER BY below reproduces the two-class sequence.
func (s *Store) ListDrafts(ctx context.Context, userID string) ([]Draft, error) {
	rows, err := s.DB.QueryContext(ctx, s.query(`SELECT id, intent, biz_role_id, updated_at, created_at
		FROM sessions
		WHERE user_id = ?
		  AND solution_identity_json = ?
		  AND is_headless = ?
		  AND NOT EXISTS (SELECT 1 FROM agent_board_session abs WHERE abs.session_id = sessions.id)
		  AND NOT EXISTS (SELECT 1 FROM scheduled_task_sessions sts WHERE sts.session_id = sessions.id)
		ORDER BY is_pinned DESC, pinned_at DESC, created_at DESC`),
		userID, appDevSolutionIdentityJSON, false)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	drafts := make([]Draft, 0)
	for rows.Next() {
		var (
			draft     Draft
			bizRoleID sql.NullString
			updatedAt sql.NullString
			createdAt string
		)
		if err := rows.Scan(&draft.SessionID, &draft.Label, &bizRoleID, &updatedAt, &createdAt); err != nil {
			return nil, err
		}
		draft.SessionType = "draft"
		draft.Label = strings.TrimSpace(draft.Label)
		if draft.Label == "" {
			draft.Label = UnnamedTitle
		}
		draft.BizRoleID = DefaultBizRoleID
		if bizRoleID.Valid && strings.TrimSpace(bizRoleID.String) != "" {
			draft.BizRoleID = bizRoleID.String
		}
		// The label timestamp is updated_at falling back to created_at. The
		// value goes through the same parse/format the Python route applied:
		// the Go consumer writes updated_at with time.RFC3339Nano, which can
		// carry nine fractional digits and a "Z", while python-isoformat output
		// is six digits with "+00:00". Returning the stored string unchanged
		// would change the response for any draft that has been run.
		stamp := createdAt
		if updatedAt.Valid && updatedAt.String != "" {
			stamp = updatedAt.String
		}
		draft.CreatedAt = pythonISOTimestamp(stamp)
		drafts = append(drafts, draft)
	}
	return drafts, rows.Err()
}

func (s *Store) queryProjects(ctx context.Context, query string, args ...any) ([]Project, error) {
	rows, err := s.DB.QueryContext(ctx, s.query(query), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	projects := make([]Project, 0)
	for rows.Next() {
		var (
			project  Project
			favorite sql.NullBool
			ownerID  sql.NullString
		)
		if err := rows.Scan(&project.ID, &project.UserID, &project.Name, &project.Description,
			&project.WorkspacePath, &project.CreateMode, &project.Status, &project.CreatedAt,
			&project.UpdatedAt, &favorite, &ownerID); err != nil {
			return nil, err
		}
		project.IsFavorite = favorite.Valid && favorite.Bool
		project.OwnerSessionID = nullableString(ownerID)
		projects = append(projects, project)
	}
	return projects, rows.Err()
}

// pythonISOTimestamp renders an ISO-8601 column the way datetime.isoformat()
// does: six fractional digits at most, truncated rather than rounded, and an
// explicit "+00:00" offset for UTC instead of "Z".
//
// An unparseable value is returned unchanged: a display-only timestamp is not
// worth failing the whole drafts list over.
func pythonISOTimestamp(value string) string {
	trimmed := strings.TrimSpace(value)
	parsed, err := time.Parse(time.RFC3339Nano, trimmed)
	if err != nil {
		// Python's isoformat omits the offset only for naive values; the stored
		// form may also be one of the layouts parseISOTime accepts.
		if parsed, err = time.Parse("2006-01-02T15:04:05.999999999", trimmed); err != nil {
			return value
		}
	}
	parsed = parsed.UTC().Truncate(time.Microsecond)
	// A "999999" layout drops trailing zeroes from the fraction, so .120000 would
	// come out as .12 while isoformat always emits six digits. The fraction is
	// built explicitly instead.
	fraction := ""
	if micro := parsed.Nanosecond() / 1000; micro != 0 {
		fraction = fmt.Sprintf(".%06d", micro)
	}
	return parsed.Format("2006-01-02T15:04:05") + fraction + "+00:00"
}

func nullableString(value sql.NullString) *string {
	if !value.Valid {
		return nil
	}
	text := value.String
	return &text
}
