// Package sessioncap authenticates link access to registered anonymous sessions.
package sessioncap

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"regexp"
	"strings"
)

const OwnerPrefix = "anonymous-"
const TokenPrefix = "ba-anonymous-"

var uuid = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

func SessionID(owner string) string {
	id := strings.TrimPrefix(owner, OwnerPrefix)
	if owner != id && uuid.MatchString(id) {
		return id
	}
	return ""
}

// Resolve never infers link access from UUID format alone: registration and owner
// must agree. The caller still owns license checks and transport admission.
func Resolve(ctx context.Context, database *sql.DB, token string, method, path string) (string, bool, error) {
	if !strings.HasPrefix(token, TokenPrefix) {
		return "", false, nil
	}
	id := strings.TrimPrefix(token, TokenPrefix)
	if !uuid.MatchString(id) || !(AllowsHTTP(method, path, id) || path == "/socket.io/" || path == "/socket.io") {
		return "", true, errors.New("session capability does not allow this operation")
	}
	owner := OwnerPrefix + id
	var creator string
	err := database.QueryRowContext(ctx, `SELECT a.created_by FROM anonymous_sessions a JOIN sessions s ON s.id=a.session_id WHERE a.session_id=$1 AND s.user_id=$2`, id, owner).Scan(&creator)
	if err != nil {
		return "", true, err
	}
	return owner, true, nil
}

// Keep this allowlist aligned with host/sessions/anonymous.py.
func AllowsHTTP(method, path, id string) bool {
	prefix := "/api/sessions/" + id
	if path == prefix {
		return method == http.MethodGet
	}
	if !strings.HasPrefix(path, prefix+"/") {
		return false
	}
	rest := strings.TrimPrefix(path, prefix+"/")
	resource := strings.SplitN(rest, "/", 2)[0]
	if method == http.MethodGet {
		if rest == "replay/preview" {
			return true
		}
		switch resource {
		case "messages", "history", "turns", "turn-index", "turn-commands", "media", "ls", "files", "download-dir", "checkpoints", "tasks", "context-stats", "background-tasks", "solution-files", "feedback":
			return true
		}
	}
	if method == http.MethodPut {
		parts := strings.Split(rest, "/")
		return len(parts) == 3 && parts[0] == "turns" && parts[1] != "" && parts[2] == "feedback"
	}
	if method == http.MethodPost {
		return resource == "upload" || rest == "checkout" || (resource == "background-tasks" && strings.HasSuffix(rest, "/stop"))
	}
	return false
}
