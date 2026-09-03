package auth

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strings"
)

type contextKey string

const userIDKey contextKey = "blade.user_id"

func UserIDFromContext(ctx context.Context) (string, bool) {
	v, ok := ctx.Value(userIDKey).(string)
	return v, ok
}

func RequireReadableSession(client *Client, database *sql.DB, next http.Handler) http.Handler {
	return requireSession(client, database, next, false)
}

func RequireOwnedSession(client *Client, database *sql.DB, next http.Handler) http.Handler {
	return requireSession(client, database, next, true)
}

// Query-token variants are explicit opt-ins for routes that historically allow URL tokens.
func RequireReadableSessionWithQueryToken(client *Client, database *sql.DB, next http.Handler) http.Handler {
	return requireSessionWithQueryToken(client, database, next, false, true)
}

func RequireOwnedSessionWithQueryToken(client *Client, database *sql.DB, next http.Handler) http.Handler {
	return requireSessionWithQueryToken(client, database, next, true, true)
}

func requireSession(client *Client, database *sql.DB, next http.Handler, owned bool) http.Handler {
	return requireSessionWithQueryToken(client, database, next, owned, false)
}

func requireSessionWithQueryToken(client *Client, database *sql.DB, next http.Handler, owned bool, queryToken bool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		applyCORS(w, r)
		userID, err := client.userID(r.Context(), r, queryToken)
		if err != nil {
			status := http.StatusUnauthorized
			var upstreamErr *UpstreamError
			if errors.As(err, &upstreamErr) {
				status = upstreamErr.Status
				for key, values := range upstreamErr.Header {
					switch http.CanonicalHeaderKey(key) {
					case "Access-Control-Allow-Origin", "Access-Control-Allow-Credentials", "Access-Control-Allow-Headers", "Access-Control-Allow-Methods":
						w.Header().Set(key, strings.Join(values, ", "))
					case "Set-Cookie", "Vary":
						for _, value := range values {
							w.Header().Add(key, value)
						}
					}
				}
			}
			message := http.StatusText(status)
			if upstreamErr != nil && upstreamErr.Detail != "" {
				message = upstreamErr.Detail
			}
			http.Error(w, message, status)
			return
		}
		sessionID := r.PathValue("session_id")
		if sessionID == "" {
			sessionID = r.URL.Query().Get("session_id")
		}
		var owner sql.NullString
		var shared bool
		err = database.QueryRowContext(r.Context(), `SELECT user_id, shared FROM sessions WHERE id = $1`, sessionID).Scan(&owner, &shared)
		if err == sql.ErrNoRows {
			http.Error(w, "Not Found", http.StatusNotFound)
			return
		}
		if err != nil {
			http.Error(w, "Internal Server Error", http.StatusInternalServerError)
			return
		}
		allowed := owner.Valid && owner.String == userID
		if !owned {
			if allowed {
				// Owner access is canonical and does not require a project row.
			} else if shared {
				allowed = true
			} else {
				var member int
				err = database.QueryRowContext(r.Context(), `SELECT COUNT(*) FROM agent_board_project_member m JOIN agent_board_session s ON s.project_id = m.project_id WHERE s.session_id = $1 AND m.user_id = $2`, sessionID, userID).Scan(&member)
				if err != nil {
					http.Error(w, "Internal Server Error", http.StatusInternalServerError)
					return
				}
				allowed = member > 0
			}
		}
		if !allowed {
			http.Error(w, "Access denied", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), userIDKey, userID)))
	})
}

// applyCORS mirrors the Python CORSMiddleware contract for every Go-owned response,
// including local ACL/database failures and successful handlers.
func applyCORS(w http.ResponseWriter, r *http.Request) {
	if origin := r.Header.Get("Origin"); origin != "" {
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Set("Access-Control-Allow-Credentials", "true")
		w.Header().Add("Vary", "Origin")
	}
}
