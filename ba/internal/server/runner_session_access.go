package server

import (
	"database/sql"
	"errors"
	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"net/http"
)

func registerRunnerSessionAccess(mux *http.ServeMux, db *sql.DB, postgres bool) {
	mux.HandleFunc("POST /api/internal/runner/session-access", func(w http.ResponseWriter, r *http.Request) {
		var lookup struct {
			SessionID       string `json:"session_id"`
			UserID          string `json:"user_id"`
			CheckIdle       bool   `json:"check_idle"`
			RunID           string `json:"run_id"`
			ConsumedRequest string `json:"consumed_request"`
			RequestID       string `json:"request_id"`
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
		if lookup.RequestID != "" {
			var cancelled bool
			err := db.QueryRowContext(r.Context(), `SELECT EXISTS (
				SELECT 1 FROM queued_chat_messages q JOIN sessions s ON s.id=q.session_id
				WHERE q.session_id=`+sqlBind(postgres, 1)+` AND q.client_request_id=`+sqlBind(postgres, 2)+`
				AND q.status='cancelled' AND (s.subagent_readonly OR q.client_request_id LIKE 'board-task:%'))`, lookup.SessionID, lookup.RequestID).Scan(&cancelled)
			if err != nil {
				writeJSONError(w, http.StatusServiceUnavailable, "暂时无法读取会话队列")
				return
			}
			if cancelled {
				writeJSONError(w, http.StatusGone, "后台执行请求已取消")
				return
			}
		}
		result := map[string]bool{"ok": true}
		if lookup.CheckIdle {
			idle, err := (chatqueue.Store{DB: db, Postgres: postgres}).IdleAfterRun(r.Context(), lookup.SessionID, lookup.RunID, lookup.ConsumedRequest)
			if err != nil {
				writeJSONError(w, http.StatusServiceUnavailable, "暂时无法读取会话队列")
				return
			}
			result["idle"] = idle
		}
		writeUserJSON(w, http.StatusOK, result)
	})
}
