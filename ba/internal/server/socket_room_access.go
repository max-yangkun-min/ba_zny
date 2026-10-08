package server

import (
	"context"
	"database/sql"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
)

// The database owns membership. A cached Socket.IO room alone cannot grant
// access after revocation, even if its eviction command has not arrived.
func socketRoomMembers(database *sql.DB) socketiogateway.RoomMembers {
	return func(ctx context.Context, room string) (map[string]bool, error) {
		id, private := strings.CutPrefix(room, "chat-room:")
		if !private {
			return nil, nil
		}
		rows, err := database.QueryContext(ctx, `SELECT user_id FROM chat_room_member WHERE room_id=$1 AND kind='user' AND removed_at IS NULL`, id)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		members := map[string]bool{}
		for rows.Next() {
			var user string
			if err := rows.Scan(&user); err != nil {
				return nil, err
			}
			members[user] = true
		}
		return members, rows.Err()
	}
}
