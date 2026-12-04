package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/google/uuid"
)

const (
	adminRuntimeOpsOverviewPath     = "/api/admin/runtime-ops/overview"
	adminRuntimeOpsQueuesClearPath  = "/api/admin/runtime-ops/queues/clear"
	adminRuntimeOpsQueuesResumePath = "/api/admin/runtime-ops/queues/resume"
	adminRuntimeOpsSessionKillPath  = "/api/admin/runtime-ops/sessions/kill"
	adminRuntimeOpsRetriesClearPath = "/api/admin/runtime-ops/retries/clear"
)

type adminRuntimeOpsHandler struct {
	console  *sessionConsoleHandler
	db       *sql.DB
	postgres bool
	redis    runner.Redis
}

type adminQueueSessionItem struct {
	SessionID      string `json:"session_id"`
	SessionStatus  string `json:"session_status"`
	PendingCount   int    `json:"pending_count"`
	OldestAt       string `json:"oldest_at"`
	NewestAt       string `json:"newest_at"`
	Paused         bool   `json:"paused"`
	PauseReason    string `json:"pause_reason"`
	SessionUpdated string `json:"session_updated_at"`
}

type adminFinalizationRetryItem struct {
	SessionID     string `json:"session_id"`
	RunID         string `json:"run_id"`
	Task          string `json:"task"`
	Attempts      int    `json:"attempts"`
	NextAttemptAt string `json:"next_attempt_at"`
	ErrorCategory string `json:"error_category"`
}

type adminRuntimeOpsOverview struct {
	TotalPendingMessages int                          `json:"total_pending_messages"`
	PausedQueues         int                          `json:"paused_queues"`
	StuckSessions        int                          `json:"stuck_sessions"`
	FinalizationRetries  int                          `json:"finalization_retries"`
	RedisAvailable       bool                         `json:"redis_available"`
	RedisStreamLen       int64                        `json:"redis_stream_len"`
	RedisPendingCount    int64                        `json:"redis_pending_count"`
	ActiveLeases         int                          `json:"active_leases"`
	ExpiredLeases        int                          `json:"expired_leases"`
	MemoryIndexPending   int                          `json:"memory_index_pending"`
	Sessions             []adminQueueSessionItem      `json:"sessions"`
	Retries              []adminFinalizationRetryItem `json:"retries"`
}

func (h *adminRuntimeOpsHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	auth.ApplyCORS(w, r)
	w.Header().Set("Cache-Control", "no-store")
	if h.console == nil || h.console.identity == nil {
		writeSearchProblem(w, http.StatusServiceUnavailable, "控制台身份服务不可用")
		return
	}
	operator, claims, err := h.console.identity(r.Context(), r)
	if err != nil {
		auth.WriteAuthFailure(w, err)
		return
	}
	isAdmin, err := h.console.admin(r.Context(), operator, claims)
	if err != nil {
		writeSearchProblem(w, http.StatusServiceUnavailable, "权限暂时不可用")
		return
	}
	if !isAdmin {
		writeSearchProblem(w, http.StatusForbidden, "仅系统管理员可访问运行运维面板")
		return
	}

	switch {
	case r.URL.Path == adminRuntimeOpsOverviewPath && r.Method == http.MethodGet:
		h.handleOverview(w, r)
	case r.URL.Path == adminRuntimeOpsQueuesClearPath && r.Method == http.MethodPost:
		h.handleClearQueues(w, r)
	case r.URL.Path == adminRuntimeOpsQueuesResumePath && r.Method == http.MethodPost:
		h.handleResumeQueue(w, r)
	case r.URL.Path == adminRuntimeOpsSessionKillPath && r.Method == http.MethodPost:
		h.handleKillSession(w, r)
	case r.URL.Path == adminRuntimeOpsRetriesClearPath && r.Method == http.MethodPost:
		h.handleClearRetries(w, r)
	default:
		writeSearchProblem(w, http.StatusMethodNotAllowed, "不支持的请求方法")
	}
}

func (h *adminRuntimeOpsHandler) handleOverview(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	overview := adminRuntimeOpsOverview{
		Sessions: []adminQueueSessionItem{},
		Retries:  []adminFinalizationRetryItem{},
	}

	rows, err := h.db.QueryContext(ctx, `
		SELECT q.session_id,
		       COALESCE(s.status, ''),
		       COUNT(*) AS cnt,
		       COALESCE(MIN(q.created_at), ''),
		       COALESCE(MAX(q.created_at), ''),
		       COALESCE(mq.paused, FALSE),
		       COALESCE(mq.pause_reason, ''),
		       COALESCE(s.updated_at, '')
		FROM queued_chat_messages q
		LEFT JOIN sessions s ON s.id = q.session_id
		LEFT JOIN session_message_queues mq ON mq.session_id = q.session_id
		WHERE q.status IN ('pending', 'delivering', 'claimed')
		GROUP BY q.session_id, s.status, mq.paused, mq.pause_reason, s.updated_at
		ORDER BY cnt DESC, MIN(q.created_at) ASC
		LIMIT 100`)
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var item adminQueueSessionItem
			if scanErr := rows.Scan(
				&item.SessionID,
				&item.SessionStatus,
				&item.PendingCount,
				&item.OldestAt,
				&item.NewestAt,
				&item.Paused,
				&item.PauseReason,
				&item.SessionUpdated,
			); scanErr == nil {
				overview.TotalPendingMessages += item.PendingCount
				if item.Paused {
					overview.PausedQueues++
				}
				overview.Sessions = append(overview.Sessions, item)
			}
		}
	}
	overview.StuckSessions = len(overview.Sessions)

	retryRows, err := h.db.QueryContext(ctx, `SELECT session_id, COALESCE(run_id, ''), COALESCE(task, ''), COALESCE(attempts, 0), COALESCE(CAST(next_attempt_at AS TEXT), ''), COALESCE(error_category, '') FROM session_finalization_retry ORDER BY next_attempt_at ASC LIMIT 50`)
	if err == nil {
		defer retryRows.Close()
		for retryRows.Next() {
			var item adminFinalizationRetryItem
			if scanErr := retryRows.Scan(&item.SessionID, &item.RunID, &item.Task, &item.Attempts, &item.NextAttemptAt, &item.ErrorCategory); scanErr == nil {
				overview.Retries = append(overview.Retries, item)
			}
		}
	}
	overview.FinalizationRetries = len(overview.Retries)

	if h.redis.Client != nil {
		if n, err := h.redis.Client.XLen(ctx, "runs:pending").Result(); err == nil {
			overview.RedisAvailable = true
			overview.RedisStreamLen = n
		}
		if p, err := h.redis.Client.XPending(ctx, "runs:pending", "runners").Result(); err == nil && p != nil {
			overview.RedisAvailable = true
			overview.RedisPendingCount = p.Count
		}
	}

	nowUTC := time.Now().UTC().Format(time.RFC3339)
	_ = h.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM session_activity_lease WHERE status = 'active'`).Scan(&overview.ActiveLeases)
	_ = h.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM session_activity_lease WHERE status = 'active' AND expires_at < $1`, nowUTC).Scan(&overview.ExpiredLeases)
	_ = h.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM session_memory_index_pending`).Scan(&overview.MemoryIndexPending)

	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(overview)
}

func (h *adminRuntimeOpsHandler) handleClearQueues(w http.ResponseWriter, r *http.Request) {
	var body struct {
		SessionID string `json:"session_id"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	sid := strings.TrimSpace(body.SessionID)
	now := time.Now().UTC().Format(time.RFC3339Nano)
	b := func(i int) string { return sqlBind(h.postgres, i) }

	tx, err := h.db.BeginTx(r.Context(), nil)
	if err != nil {
		writeSearchProblem(w, http.StatusInternalServerError, "无法开启数据库事务")
		return
	}
	defer func() { _ = tx.Rollback() }()

	var cancelled int64
	if sid != "" {
		res, execErr := tx.ExecContext(r.Context(),
			"UPDATE queued_chat_messages SET status='cancelled', error="+b(1)+", version=version+1, updated_at="+b(2)+" WHERE session_id="+b(3)+" AND status IN ('pending','delivering','claimed')",
			"管理员已手动清理队列", now, sid)
		if execErr != nil {
			writeSearchProblem(w, http.StatusInternalServerError, execErr.Error())
			return
		}
		cancelled, _ = res.RowsAffected()
		_, _ = tx.ExecContext(r.Context(), "UPDATE session_message_queues SET paused="+b(1)+", pause_reason=NULL, revision=revision+1, updated_at="+b(2)+" WHERE session_id="+b(3), false, now, sid)
	} else {
		res, execErr := tx.ExecContext(r.Context(),
			"UPDATE queued_chat_messages SET status='cancelled', error="+b(1)+", version=version+1, updated_at="+b(2)+" WHERE status IN ('pending','delivering','claimed')",
			"管理员已手动全局清理队列", now)
		if execErr != nil {
			writeSearchProblem(w, http.StatusInternalServerError, execErr.Error())
			return
		}
		cancelled, _ = res.RowsAffected()
		_, _ = tx.ExecContext(r.Context(), "UPDATE session_message_queues SET paused="+b(1)+", pause_reason=NULL, revision=revision+1, updated_at="+b(2)+" WHERE paused="+b(3), false, now, true)
	}

	if err := tx.Commit(); err != nil {
		writeSearchProblem(w, http.StatusInternalServerError, err.Error())
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "cancelled_messages": cancelled})
}

func (h *adminRuntimeOpsHandler) handleResumeQueue(w http.ResponseWriter, r *http.Request) {
	var body struct {
		SessionID string `json:"session_id"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || strings.TrimSpace(body.SessionID) == "" {
		writeSearchProblem(w, http.StatusBadRequest, "缺少 session_id")
		return
	}
	sid := strings.TrimSpace(body.SessionID)
	now := time.Now().UTC().Format(time.RFC3339Nano)
	b := func(i int) string { return sqlBind(h.postgres, i) }

	res, err := h.db.ExecContext(r.Context(),
		"UPDATE session_message_queues SET paused="+b(1)+", pause_reason=NULL, revision=revision+1, updated_at="+b(2)+" WHERE session_id="+b(3),
		false, now, sid)
	if err != nil {
		writeSearchProblem(w, http.StatusInternalServerError, err.Error())
		return
	}
	updated, _ := res.RowsAffected()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "updated": updated})
}

func (h *adminRuntimeOpsHandler) handleKillSession(w http.ResponseWriter, r *http.Request) {
	var body struct {
		SessionID string `json:"session_id"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || strings.TrimSpace(body.SessionID) == "" {
		writeSearchProblem(w, http.StatusBadRequest, "缺少 session_id")
		return
	}
	sid := strings.TrimSpace(body.SessionID)
	now := time.Now().UTC().Format(time.RFC3339Nano)
	b := func(i int) string { return sqlBind(h.postgres, i) }

	tx, err := h.db.BeginTx(r.Context(), nil)
	if err != nil {
		writeSearchProblem(w, http.StatusInternalServerError, "无法开启数据库事务")
		return
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.ExecContext(r.Context(),
		"UPDATE queued_chat_messages SET status='cancelled', error="+b(1)+", version=version+1, updated_at="+b(2)+" WHERE session_id="+b(3)+" AND status IN ('pending','delivering','claimed')",
		"管理员已强行终止会话", now, sid)
	if err != nil {
		writeSearchProblem(w, http.StatusInternalServerError, err.Error())
		return
	}
	cancelled, _ := res.RowsAffected()
	_, _ = tx.ExecContext(r.Context(), "DELETE FROM session_finalization_retry WHERE session_id="+b(1), sid)
	_, _ = tx.ExecContext(r.Context(), "DELETE FROM session_pending_finalization WHERE session_id="+b(1), sid)
	_, _ = tx.ExecContext(r.Context(), "UPDATE session_message_queues SET paused="+b(1)+", pause_reason=NULL, revision=revision+1, updated_at="+b(2)+" WHERE session_id="+b(3), false, now, sid)
	_, _ = tx.ExecContext(r.Context(), "UPDATE sessions SET status='failed', updated_at="+b(1)+" WHERE id="+b(2)+" AND status NOT IN ('completed','failed')", now, sid)

	if err := tx.Commit(); err != nil {
		writeSearchProblem(w, http.StatusInternalServerError, err.Error())
		return
	}
	// Send a real StopRun command to the runner stream and release any stale lease.
	if h.redis.Client != nil {
		_ = h.clearSessionRunnerState(r.Context(), sid)
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "session_id": sid, "cancelled_messages": cancelled})
}

func (h *adminRuntimeOpsHandler) clearSessionRunnerState(ctx context.Context, sessionID string) error {
	_, _ = h.redis.SendCommand(ctx, sessionID, runner.Command{
		ID:      "admin-kill-" + uuid.NewString(),
		Kind:    "StopRun",
		Payload: json.RawMessage(`{}`),
	})
	return h.redis.Client.Del(ctx, "sess:"+sessionID+":lease").Err()
}

func (h *adminRuntimeOpsHandler) handleClearRetries(w http.ResponseWriter, r *http.Request) {
	var body struct {
		SessionID string `json:"session_id"`
		RunID     string `json:"run_id"`
		Task      string `json:"task"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil && !errors.Is(err, io.EOF) {
		writeSearchProblem(w, http.StatusBadRequest, "请求体 JSON 格式错误")
		return
	}
	sid := strings.TrimSpace(body.SessionID)
	runID := strings.TrimSpace(body.RunID)
	task := strings.TrimSpace(body.Task)
	if (sid != "" || runID != "" || task != "") && (sid == "" || runID == "") {
		writeSearchProblem(w, http.StatusBadRequest, "单条清理必须同时提供 session_id 和 run_id")
		return
	}
	b := func(i int) string { return sqlBind(h.postgres, i) }

	tx, err := h.db.BeginTx(r.Context(), nil)
	if err != nil {
		writeSearchProblem(w, http.StatusInternalServerError, "无法开启数据库事务")
		return
	}
	defer func() { _ = tx.Rollback() }()

	var res sql.Result
	if sid != "" && runID != "" {
		res, err = tx.ExecContext(r.Context(),
			"DELETE FROM session_finalization_retry WHERE session_id="+b(1)+" AND run_id="+b(2)+" AND task="+b(3),
			sid, runID, task)
		if err == nil {
			_, _ = tx.ExecContext(r.Context(),
				"DELETE FROM session_pending_finalization WHERE session_id="+b(1)+" AND run_id="+b(2)+" AND NOT EXISTS (SELECT 1 FROM session_finalization_retry r WHERE r.session_id=session_pending_finalization.session_id AND r.run_id=session_pending_finalization.run_id)",
				sid, runID)
		}
	} else {
		res, err = tx.ExecContext(r.Context(), "DELETE FROM session_finalization_retry")
		if err == nil {
			_, _ = tx.ExecContext(r.Context(), "DELETE FROM session_pending_finalization")
		}
	}
	if err != nil {
		writeSearchProblem(w, http.StatusInternalServerError, err.Error())
		return
	}
	deleted, _ := res.RowsAffected()
	if err := tx.Commit(); err != nil {
		writeSearchProblem(w, http.StatusInternalServerError, err.Error())
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "deleted_retries": deleted})
}
