package sessions

import (
	"context"
	"database/sql"

	"github.com/google/uuid"
)

// A conversation index follows the active branch, including structural entries
// that contain no searchable text themselves. Keep the control-only cases in
// sync with the background conversation projection.
func AffectsConversationSearch(entry Entry) bool {
	switch entry.Kind {
	case "message", "truncate", "rewind_marker", "workspace_change", "compaction":
		return true
	case "session_header", "run_start", "step_start", "step_end", "loop_started", "loop_ended", "run_end", "run_rejected":
		return false
	default:
		return entry.ID != "" && !IsDetachedAnnotation(entry.Kind)
	}
}

// InvalidateConversationSearch gives every consumed change a distinct token,
// including changes to sessions that have never been indexed. Use the same
// parent-before-document lock order as the background publisher.
func InvalidateConversationSearch(ctx context.Context, tx *sql.Tx, sessionID string, postgres bool) error {
	tokenArg, idArg, lock := "?", "?", ""
	if postgres {
		tokenArg, idArg, lock = "$1", "$2", " FOR KEY SHARE"
	}
	_, err := tx.ExecContext(ctx, `INSERT INTO session_search_documents
		(session_id,user_id,body,history_signature,indexed_at)
		SELECT id,user_id,'',`+tokenArg+`,''
		FROM sessions WHERE id=`+idArg+` AND user_id IS NOT NULL AND user_id<>''`+lock+`
		ON CONFLICT (session_id) DO UPDATE SET
		user_id=excluded.user_id,body='',history_signature=excluded.history_signature,indexed_at=''`,
		"dirty:"+uuid.NewString(), sessionID)
	return err
}
