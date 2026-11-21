package sessions

import (
	"context"
	"database/sql"
	"errors"
	"strings"
)

func IsReplayChild(child Session) bool {
	return child.SubagentReadonly && strings.HasPrefix(child.ID, "replay-child-") && child.SubagentCreateRequestID != nil &&
		strings.HasPrefix(*child.SubagentCreateRequestID, "replay:")
}

func (r *Reader) SubagentReadonly(ctx context.Context, id string) (bool, error) {
	var readonly bool
	err := r.db.QueryRowContext(ctx, "SELECT subagent_readonly FROM sessions WHERE id="+r.bind(1), id).Scan(&readonly)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return readonly, err
}

// Subagents is scoped to the owning parent, independently of project access.
func (r *Reader) Subagents(ctx context.Context, parentID, userID string) ([]Session, error) {
	rows, err := r.db.QueryContext(ctx,
		"SELECT "+sessionColumns+" FROM sessions WHERE parent_session_id="+r.bind(1)+" AND user_id="+r.bind(2)+" ORDER BY created_at,subagent_name",
		parentID, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []Session
	for rows.Next() {
		child, err := scanSession(rows)
		if err != nil {
			return nil, err
		}
		result = append(result, child)
	}
	return result, rows.Err()
}
