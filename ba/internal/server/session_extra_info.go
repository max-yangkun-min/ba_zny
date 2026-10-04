package server

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

const (
	extraInfoByTaskPath = "/api/sessions/extra_info/by_task/{task_id}"
	extraInfoPostPath   = "/api/sessions/{session_id}/upset_extra_info"
	extraInfoGetPath    = "/api/sessions/{session_id}/extra_info"
)

// NewSessionExtraInfoHandler returns the three extra-info endpoints. The
// handler is deliberately independent from the process router so its behavior
// can be compared with Python using an in-memory database.
func NewSessionExtraInfoHandler(database *sql.DB, driver sessions.Driver, authClient *auth.Client) http.Handler {
	reader := sessions.NewReader(database, driver)
	mux := http.NewServeMux()

	// These endpoints intentionally keep the Python route's narrow ACL: only
	// the session owner may write, and reads are allowed to the owner or for a
	// session explicitly marked shared.  Project membership is not part of the
	// legacy extra-info contract, so do not use the broader generic session
	// middleware here.
	owned := auth.RequireAuthenticated(authClient, extraSessionACL(database, driver, true, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handleExtraInfoUpsert(reader, w, r)
	})))
	readable := auth.RequireAuthenticated(authClient, extraSessionACL(database, driver, false, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handleExtraInfoGet(reader, w, r)
	})))
	byTask := auth.RequireAuthenticated(authClient, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handleExtraInfoByTask(reader, database, driver, w, r)
	}))

	mux.Handle(extraInfoByTaskPath, byTask)
	mux.Handle(extraInfoPostPath, owned)
	mux.Handle(extraInfoGetPath, readable)
	return mux
}

func extraSessionACL(database *sql.DB, driver sessions.Driver, owned bool, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		userID, ok := auth.UserIDFromContext(r.Context())
		if !ok {
			writeJSONError(w, http.StatusUnauthorized, http.StatusText(http.StatusUnauthorized))
			return
		}
		var owner *string
		var shared bool
		sessionID := r.PathValue("session_id")
		err := database.QueryRowContext(r.Context(), `SELECT user_id,shared FROM sessions WHERE id=`+placeholderFor(driver, 1), sessionID).Scan(&owner, &shared)
		if errors.Is(err, sql.ErrNoRows) {
			writeJSONError(w, http.StatusNotFound, "Session not found")
			return
		}
		if err != nil {
			writeJSONError(w, http.StatusInternalServerError, "failed to check session access")
			return
		}
		if !sessions.IsSessionOwner(owner, userID) {
			if owned || !sessions.IsOwnerOrShared(owner, shared, userID) {
				writeJSONError(w, http.StatusForbidden, "Access denied")
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func handleExtraInfoUpsert(reader *sessions.Reader, w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w, http.MethodPost)
		return
	}
	// FastAPI parses a JSON object into a dict. Keep a bounded body and UseNumber
	// so large counters survive the Go/Python handoff unchanged.
	r.Body = http.MaxBytesReader(w, r.Body, 16<<20)
	var body json.RawMessage
	decoder := json.NewDecoder(r.Body)
	decoder.UseNumber()
	if err := decoder.Decode(&body); err != nil {
		writeJSONError(w, http.StatusUnprocessableEntity, "invalid JSON body")
		return
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		writeJSONError(w, http.StatusUnprocessableEntity, "invalid JSON body")
		return
	}
	value, err := decodeExtraBody(body)
	if err != nil {
		writeJSONError(w, http.StatusUnprocessableEntity, err.Error())
		return
	}
	sessionID := r.PathValue("session_id")
	info, err := reader.UpsertExtraInfo(r.Context(), sessionID, value)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, "failed to save extra info")
		return
	}
	writeExtraInfo(w, info, sessionID)
}

func handleExtraInfoGet(reader *sessions.Reader, w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		methodNotAllowed(w, http.MethodGet)
		return
	}
	sessionID := r.PathValue("session_id")
	info, err := reader.GetExtraInfo(r.Context(), sessionID)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, "failed to read extra info")
		return
	}
	writeExtraInfo(w, info, sessionID)
}

func handleExtraInfoByTask(reader *sessions.Reader, database *sql.DB, driver sessions.Driver, w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		methodNotAllowed(w, http.MethodGet)
		return
	}
	taskID := r.PathValue("task_id")
	rows, err := reader.FindExtraInfoByTaskID(r.Context(), taskID)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, "failed to read extra info")
		return
	}
	userID, ok := auth.UserIDFromContext(r.Context())
	if !ok {
		writeJSONError(w, http.StatusUnauthorized, http.StatusText(http.StatusUnauthorized))
		return
	}
	for _, info := range rows {
		var owner *string
		var shared bool
		err := database.QueryRowContext(r.Context(), `SELECT user_id,shared FROM sessions WHERE id=`+placeholderFor(driver, 1), info.SessionID).Scan(&owner, &shared)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				continue
			}
			writeJSONError(w, http.StatusInternalServerError, "failed to check session access")
			return
		}
		if sessions.IsOwnerOrShared(owner, shared, userID) {
			writeExtraInfo(w, &info, info.SessionID)
			return
		}
	}
	writeExtraInfo(w, nil, nil)
}

func decodeExtraBody(raw []byte) (json.RawMessage, error) {
	if !utf8.Valid(raw) {
		return nil, errors.New("invalid JSON body")
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return nil, errors.New("invalid JSON body")
	}
	object, ok := value.(map[string]any)
	if !ok {
		return nil, errors.New("extra must be a JSON object")
	}
	if len(object) == 1 {
		if extra, exists := object["extra"]; exists {
			if _, ok := extra.(map[string]any); !ok {
				return nil, errors.New("extra must be a JSON object")
			}
			value = extra
		}
	}
	canonical, err := marshalExtraJSON(value)
	if err != nil {
		return nil, errors.New("invalid JSON body")
	}
	return canonical, nil
}

func marshalExtraJSON(value any) ([]byte, error) {
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(out.Bytes(), []byte{'\n'}), nil
}

func writeExtraInfo(w http.ResponseWriter, info *sessions.ExtraInfo, sessionID any) {
	payload := extraInfoResponse{SessionID: sessionID}
	if info != nil {
		payload.SessionID = info.SessionID
		payload.Extra = json.RawMessage(info.Extra)
		payload.CreatedAt = pythonTime(info.CreatedAt)
		payload.UpdatedAt = pythonTime(info.UpdatedAt)
	}
	w.Header().Set("Content-Type", "application/json")
	encoder := json.NewEncoder(w)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(payload)
}

// extraInfoResponse deliberately follows the Python route's insertion order:
// clients normally treat JSON object order as insignificant, but stable output
// is useful for migration diffs and fixture comparisons.
type extraInfoResponse struct {
	SessionID any    `json:"session_id"`
	Extra     any    `json:"extra"`
	CreatedAt string `json:"created_at,omitempty"`
	UpdatedAt string `json:"updated_at,omitempty"`
}

func pythonTime(t time.Time) string {
	// datetime.isoformat() uses timespec="auto": it omits the fractional
	// component when microseconds are zero and otherwise emits six digits.
	format := "2006-01-02T15:04:05-07:00"
	if t.Nanosecond()/1000 != 0 {
		format = "2006-01-02T15:04:05.000000-07:00"
	}
	return t.Format(format)
}

func writeJSONError(w http.ResponseWriter, status int, detail string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	encoder := json.NewEncoder(w)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(map[string]string{"detail": detail})
}

func methodNotAllowed(w http.ResponseWriter, method string) {
	w.Header().Set("Allow", method)
	writeJSONError(w, http.StatusMethodNotAllowed, http.StatusText(http.StatusMethodNotAllowed))
}

// placeholderFor keeps the handler usable with both drivers. SQLite accepts
// PostgreSQL-style numbered parameters, but using the native marker avoids
// relying on that implementation detail in older SQLite builds.
func placeholderFor(driver sessions.Driver, index int) string {
	if driver == sessions.SQLite {
		return "?"
	}
	if index <= 0 {
		return "?"
	}
	return fmt.Sprintf("$%d", index)
}
