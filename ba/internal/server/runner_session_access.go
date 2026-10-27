package server

import (
	"database/sql"
	"errors"
	"net/http"
)

func registerRunnerSessionAccess(mux *http.ServeMux, db *sql.DB, postgres bool) {
	mux.HandleFunc("POST /api/internal/runner/session-access", func(w http.ResponseWriter, r *http.Request) {
		var lookup struct {
			SessionID string `json:"session_id"`
			UserID    string `json:"user_id"`
		}
		if !decodeRunnerRequest(w, r, &lookup) {
			return
		}
		var owner string
		err := db.QueryRowContext(r.Context(), "SELECT user_id FROM sessions WHERE id="+sqlBind(postgres, 1)+" AND user_id="+sqlBind(postgres, 2), lookup.SessionID, lookup.UserID).Scan(&owner)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				writeJSONError(w, http.StatusNotFound, "找不到会话")
			} else {
				writeJSONError(w, http.StatusServiceUnavailable, "暂时无法读取会话")
			}
			return
		}
		writeUserJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})
}
