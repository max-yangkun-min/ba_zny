package auth

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/diag"
)

type contextKey string

const (
	userIDKey       contextKey = "blade.user_id"
	sessionOwnerKey contextKey = "blade.session_owner"
)

func UserIDFromContext(ctx context.Context) (string, bool) {
	v, ok := ctx.Value(userIDKey).(string)
	return v, ok
}

// SessionOwnerFromContext returns the owner captured while the readable-session
// ACL was evaluated. A nil database owner intentionally has no value: shared
// sessions with no owner must remain redacted for every viewer.
func SessionOwnerFromContext(ctx context.Context) (string, bool) {
	v, ok := ctx.Value(sessionOwnerKey).(string)
	return v, ok
}

// RequireAuthenticated validates the request and stores the resulting user id
// in the request context. It is used for collection endpoints that do not have
// a session id in their path (for example, lookup by task id).
func RequireAuthenticated(client *Client, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ApplyCORS(w, r)
		userID, err := client.UserID(r.Context(), r)
		if err != nil {
			WriteAuthFailure(w, err)
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), userIDKey, userID)))
	})
}

// WriteAuthFailure renders an authentication failure the way every migrated
// route already does: the upstream status and its headers are preserved, and
// the body keeps the FastAPI detail envelope. Handlers that resolve identity
// themselves use it so a new route cannot invent a different error shape.
func WriteAuthFailure(w http.ResponseWriter, err error) {
	status := http.StatusUnauthorized
	var upstreamErr *UpstreamError
	if errors.As(err, &upstreamErr) {
		status = upstreamErr.Status
		CopyErrorHeaders(w, upstreamErr.Header, true)
	}
	message := http.StatusText(status)
	if upstreamErr != nil && upstreamErr.Detail != "" {
		message = upstreamErr.Detail
	}
	writeAuthError(w, status, message)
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
		ApplyCORS(w, r)
		userID, err := client.userID(r.Context(), r, queryToken)
		if err != nil {
			status := http.StatusUnauthorized
			var upstreamErr *UpstreamError
			if errors.As(err, &upstreamErr) {
				status = upstreamErr.Status
				CopyErrorHeaders(w, upstreamErr.Header, true)
			}
			message := http.StatusText(status)
			if upstreamErr != nil && upstreamErr.Detail != "" {
				message = upstreamErr.Detail
			}
			writeAuthError(w, status, message)
			return
		}
		// Authorize the same canonical path segment that route handlers load.
		// Some tests and adapters call a handler without a ServeMux, so
		// PathValue can be empty even when the URL contains /api/sessions/{id}.
		// Falling back to query session_id first would let a caller authorize one
		// session and have the downstream handler load another one.
		sessionID := sessionIDForRequest(r)
		var owner sql.NullString
		var shared bool
		err = database.QueryRowContext(r.Context(), `SELECT user_id, shared FROM sessions WHERE id = $1`, sessionID).Scan(&owner, &shared)
		if err == sql.ErrNoRows {
			writeAuthError(w, http.StatusNotFound, "Not Found")
			return
		}
		if err != nil {
			// The response body is deliberately opaque, so this is the only
			// place the real failure is still available.
			diag.Report("session_owner_lookup", err, diag.Fields{
				Route: r.URL.Path, SessionID: sessionID, UserID: userID,
			})
			writeAuthError(w, http.StatusInternalServerError, "Internal Server Error")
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
					diag.Report("session_project_member_lookup", err, diag.Fields{
						Route: r.URL.Path, SessionID: sessionID, UserID: userID,
					})
					writeAuthError(w, http.StatusInternalServerError, "Internal Server Error")
					return
				}
				allowed = member > 0
			}
		}
		if !allowed {
			writeAuthError(w, http.StatusForbidden, "Access denied")
			return
		}
		requestContext := context.WithValue(r.Context(), userIDKey, userID)
		if owner.Valid {
			requestContext = context.WithValue(requestContext, sessionOwnerKey, owner.String)
		}
		next.ServeHTTP(w, r.WithContext(requestContext))
	})
}

func sessionIDForRequest(r *http.Request) string {
	if id := r.PathValue("session_id"); id != "" {
		return id
	}
	const prefix = "/api/sessions/"
	escaped := r.URL.EscapedPath()
	if strings.HasPrefix(escaped, prefix) {
		rest := strings.TrimPrefix(escaped, prefix)
		if rest == "" {
			return ""
		}
		if slash := strings.IndexByte(rest, '/'); slash >= 0 {
			rest = rest[:slash]
		}
		if rest == "" {
			return ""
		}
		id, err := url.PathUnescape(rest)
		if err != nil {
			return ""
		}
		return id
	}
	return r.URL.Query().Get("session_id")
}

// writeAuthError preserves FastAPI's JSON error envelope.  A number of
// clients (including the browser extension) decode authentication failures as
// JSON and use the detail to decide whether to refresh credentials.
func writeAuthError(w http.ResponseWriter, status int, detail string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	encoder := json.NewEncoder(w)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(struct {
		Detail string `json:"detail"`
	}{Detail: detail})
}

// ApplyCORS mirrors the Python CORSMiddleware contract for every Go-owned response,
// including local ACL/database failures and successful handlers.
func ApplyCORS(w http.ResponseWriter, r *http.Request) {
	if origin := r.Header.Get("Origin"); origin != "" {
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Set("Access-Control-Allow-Credentials", "true")
		for _, value := range w.Header().Values("Vary") {
			for _, token := range strings.Split(value, ",") {
				if strings.EqualFold(strings.TrimSpace(token), "Origin") {
					return
				}
			}
		}
		w.Header().Add("Vary", "Origin")
	}
}

// CopyErrorHeaders preserves the authentication bridge error contract without
// forwarding unrelated upstream headers. Collection handlers that already own
// CORS pass false, retaining their existing origin policy.
func CopyErrorHeaders(w http.ResponseWriter, headers http.Header, includeCORS bool) {
	for key, values := range headers {
		switch http.CanonicalHeaderKey(key) {
		case "Set-Cookie", "Vary":
			for _, value := range values {
				w.Header().Add(key, value)
			}
		case "Retry-After":
			w.Header().Set(key, headers.Get(key))
			exposeRetryAfter(w.Header())
		case "Access-Control-Allow-Origin", "Access-Control-Allow-Credentials", "Access-Control-Allow-Headers", "Access-Control-Allow-Methods":
			if includeCORS {
				w.Header().Set(key, strings.Join(values, ", "))
			}
		}
	}
}

func exposeRetryAfter(headers http.Header) {
	exposed := strings.Join(headers.Values("Access-Control-Expose-Headers"), ", ")
	for _, name := range strings.Split(exposed, ",") {
		if strings.EqualFold(strings.TrimSpace(name), "Retry-After") {
			return
		}
	}
	if exposed != "" {
		exposed += ", "
	}
	headers.Set("Access-Control-Expose-Headers", exposed+"Retry-After")
}
