package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/google/uuid"
)

const maxStorageJobs = 50

type storageJobResult struct {
	SessionID string `json:"session_id"`
	Status    string `json:"status"`
	Reason    string `json:"reason,omitempty"`
	Before    int64  `json:"before_bytes"`
	After     int64  `json:"after_bytes"`
	Freed     int64  `json:"freed_bytes"`
}

type storageJob struct {
	ID        string             `json:"job_id"`
	Action    string             `json:"action"`
	Status    string             `json:"status"`
	Total     int                `json:"total"`
	Done      int                `json:"done"`
	Succeeded int                `json:"succeeded"`
	Skipped   int                `json:"skipped"`
	Failed    int                `json:"failed"`
	Before    int64              `json:"before_bytes"`
	After     int64              `json:"after_bytes"`
	Freed     int64              `json:"freed_bytes"`
	Results   []storageJobResult `json:"results"`
}

type adminStorageHandler struct {
	console     *sessionConsoleHandler
	store       sessions.StorageGovernance
	maintenance RunnerSessionMaintenanceQuery

	mu    sync.Mutex
	jobs  map[string]*storageJob
	order []string
	// One active job processes its selections serially.
}

func (h *adminStorageHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	auth.ApplyCORS(w, r)
	w.Header().Set("Cache-Control", "no-store")
	if h.console.identity == nil {
		writeSearchProblem(w, 503, "控制台身份服务不可用")
		return
	}
	operator, claims, err := h.console.identity(r.Context(), r)
	if err != nil {
		auth.WriteAuthFailure(w, err)
		return
	}
	isAdmin, err := h.console.admin(r.Context(), operator, claims)
	if err != nil {
		writeSearchProblem(w, 503, "权限暂时不可用")
		return
	}
	if !isAdmin {
		writeSearchProblem(w, 403, "需要管理员权限")
		return
	}

	switch strings.TrimSuffix(r.URL.Path, "/") {
	case "/api/admin/storage/sessions":
		filter, err := parseStorageFilter(r)
		if err != nil {
			writeSearchProblem(w, 400, "筛选条件无效")
			return
		}
		scan, err := h.store.Scan(r.Context(), filter)
		if err != nil {
			slog.Warn("admin storage scan failed", "operator", operator, "error", err)
			writeSearchProblem(w, 503, "扫描未完成，请重试")
			return
		}
		writeSearchJSON(w, 200, scan)
	case "/api/admin/storage/compact":
		h.startJob(w, r, operator, "compact")
	case "/api/admin/storage/delete":
		h.startJob(w, r, operator, "delete")
	default:
		h.mu.Lock()
		job, exists := h.jobs[r.PathValue("job_id")]
		var snapshot storageJob
		if exists {
			snapshot = *job
			snapshot.Results = slices.Clone(job.Results)
		}
		h.mu.Unlock()
		if !exists {
			writeSearchProblem(w, 404, "任务不存在或已过期")
			return
		}
		writeSearchJSON(w, 200, snapshot)
	}
}

func parseStorageFilter(r *http.Request) (sessions.StorageFilter, error) {
	q := r.URL.Query()
	filter := sessions.StorageFilter{MinBytes: 10 << 20, Limit: 100, UserID: q.Get("user_id")}
	if q.Has("min_bytes") {
		n, err := strconv.ParseInt(q.Get("min_bytes"), 10, 64)
		if err != nil || n < 0 {
			return filter, errors.New("min_bytes")
		}
		filter.MinBytes = n
	}
	if q.Has("inactive_days") {
		days, err := strconv.Atoi(q.Get("inactive_days"))
		if err != nil || days < 0 || days > 365000 {
			return filter, errors.New("inactive_days")
		}
		filter.InactiveDays = days
	}
	if q.Has("limit") {
		limit, err := strconv.Atoi(q.Get("limit"))
		if err != nil || limit < 1 {
			return filter, errors.New("limit")
		}
		filter.Limit = min(limit, 500)
	}
	if q.Has("only_legacy") {
		legacy, err := strconv.ParseBool(q.Get("only_legacy"))
		if err != nil {
			return filter, err
		}
		filter.OnlyLegacy = legacy
	}
	return filter, nil
}

func (h *adminStorageHandler) startJob(w http.ResponseWriter, r *http.Request, operator, action string) {
	var request struct {
		IDs     []string `json:"session_ids"`
		Confirm bool     `json:"confirm"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	decoder := json.NewDecoder(r.Body)
	if err := decoder.Decode(&request); err != nil || len(request.IDs) == 0 || decoder.Decode(new(any)) != io.EOF {
		writeSearchProblem(w, 400, "请选择要处理的会话")
		return
	}
	if action == "delete" && !request.Confirm {
		writeSearchProblem(w, 400, "请确认永久删除选中的会话")
		return
	}
	seen := make(map[string]bool)
	ids := make([]string, 0, min(len(request.IDs), 200))
	for _, id := range request.IDs {
		if validSessionID(id) == "" || strings.TrimSpace(id) != id {
			writeSearchProblem(w, 400, "无效的会话编号")
			return
		}
		if !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	if len(ids) > 200 {
		writeSearchProblem(w, 400, "单次最多处理 200 个会话")
		return
	}

	h.mu.Lock()
	if h.jobs == nil {
		h.jobs = make(map[string]*storageJob)
	}
	if len(h.order) > 0 && h.jobs[h.order[len(h.order)-1]].Status == "running" {
		h.mu.Unlock()
		writeSearchProblem(w, 409, "已有存储任务正在处理，请稍后重试")
		return
	}
	if len(h.order) >= maxStorageJobs {
		delete(h.jobs, h.order[0])
		h.order = h.order[1:]
	}
	job := &storageJob{ID: uuid.NewString(), Action: action, Status: "running", Total: len(ids), Results: []storageJobResult{}}
	h.jobs[job.ID] = job
	h.order = append(h.order, job.ID)
	h.mu.Unlock()

	go h.runJob(context.WithoutCancel(r.Context()), operator, job, ids)
	writeSearchJSON(w, 202, map[string]any{"job_id": job.ID, "status": "running", "total": len(ids)})
}

func (h *adminStorageHandler) runJob(ctx context.Context, operator string, job *storageJob, ids []string) {
	for _, id := range ids {
		result := h.process(ctx, job.Action, id)
		h.mu.Lock()
		job.Done++
		job.Before += result.Before
		job.After += result.After
		job.Freed += result.Freed
		job.Results = append(job.Results, result)
		switch result.Status {
		case "succeeded":
			job.Succeeded++
		case "skipped":
			job.Skipped++
		case "failed":
			job.Failed++
		}
		h.mu.Unlock()
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	job.Status = "completed"
	if job.Failed == job.Total {
		job.Status = "failed"
	}
	slog.Info("admin storage job finished", "operator", operator, "job_id", job.ID, "action", job.Action,
		"processed", job.Done, "succeeded", job.Succeeded, "skipped", job.Skipped, "failed", job.Failed, "freed_bytes", job.Freed)
}

func (h *adminStorageHandler) process(ctx context.Context, action, id string) storageJobResult {
	result := storageJobResult{SessionID: id, Status: "succeeded"}
	var owner sql.NullString
	err := h.store.DB.QueryRowContext(ctx, "SELECT user_id FROM sessions WHERE id=$1", id).Scan(&owner)
	if errors.Is(err, sql.ErrNoRows) {
		result.Status, result.Reason = "skipped", "会话已不存在"
		return result
	}
	if err == nil {
		err = h.store.CheckIdle(ctx, id)
	}
	if err == nil && action == "compact" {
		result.Before, result.After, err = h.store.Compact(ctx, id)
		result.Freed = result.Before - result.After
	}
	if err == nil && action == "delete" {
		result.Before, result.After, err = h.measureDelete(ctx, id, owner.String)
		result.Freed = result.Before - result.After
	}
	var retainedErr *serverapi.StatusError
	switch {
	case err == nil:
	case errors.Is(err, sessions.ErrHistoryBusy):
		result.Status, result.Reason = "skipped", "会话正在运行中"
	case errors.Is(err, os.ErrNotExist) && action == "compact":
		result.Status, result.Reason = "skipped", "会话没有可整理的记录"
	case errors.As(err, &retainedErr) && retainedErr.Code == 409:
		var problem struct {
			Detail string `json:"detail"`
		}
		_ = json.Unmarshal([]byte(retainedErr.Body), &problem)
		result.Status, result.Reason = "skipped", "会话正在运行或关联的数据暂不能清理"
		if problem.Detail != "" {
			result.Reason = problem.Detail
		}
	default:
		slog.Warn("admin storage session operation failed", "session_id", id, "action", action, "error", err)
		result.Status, result.Reason = "failed", "处理失败，请稍后重试"
	}
	return result
}

func (h *adminStorageHandler) measureDelete(ctx context.Context, id, owner string) (before, after int64, err error) {
	initial, err := h.store.Size(ctx, id)
	if err != nil {
		return 0, 0, err
	}
	workspaceBytes, deleteErr := h.deleteSession(ctx, id, owner)
	final, err := h.store.Size(ctx, id)
	if err != nil {
		return initial.TotalBytes, initial.TotalBytes, errors.Join(deleteErr, err)
	}
	return initial.TotalBytes + workspaceBytes, final.TotalBytes, deleteErr
}

func (h *adminStorageHandler) deleteSession(ctx context.Context, id, owner string) (int64, error) {
	var result struct {
		Deleted        bool  `json:"deleted"`
		WorkspaceBytes int64 `json:"workspace_bytes"`
	}
	err := h.maintenance.SessionMaintenance(ctx, map[string]any{
		"session_id": id, "operation": "storage-delete", "user_id": owner,
	}, &result)
	if err != nil {
		return 0, err
	}
	if !result.Deleted {
		return 0, errors.New("session was not deleted")
	}
	return result.WorkspaceBytes, nil
}

// Use the usual maintenance callback and cleanup, with the same history lock
// but without repair, pending writes, child teardown or compaction cancellation.
func deleteIdleStorageSession(w http.ResponseWriter, r *http.Request, id string, writes runner.HistoryWrites, c consumer.Consumer, query RunnerSessionMaintenanceQuery) {
	ctx := context.WithoutCancel(r.Context())
	if validSessionID(id) == "" || strings.HasPrefix(id, ".") || strings.EqualFold(id, "users") || strings.EqualFold(id, "sessions") {
		writeSearchProblem(w, 400, "无效的会话编号")
		return
	}
	writer, err := sessions.OpenPurgeWriter(writes.Workspace, id)
	if errors.Is(err, os.ErrNotExist) {
		writeSearchProblem(w, 409, "本节点没有可清理的会话文件")
		return
	}
	if errors.Is(err, sessions.ErrHistoryBusy) {
		writeSearchProblem(w, 409, "会话正在运行中")
		return
	}
	if err != nil {
		writeRunnerError(w, err)
		return
	}
	defer writer.Close()

	var hasChildren bool
	err = c.DB.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM sessions WHERE parent_session_id=$1) FROM sessions WHERE id=$1`, id).Scan(&hasChildren)
	if errors.Is(err, sql.ErrNoRows) {
		writeSearchProblem(w, 409, "会话已不存在")
		return
	}
	if err != nil {
		writeRunnerError(w, err)
		return
	}
	if hasChildren {
		writeSearchProblem(w, 409, "会话还有关联的子会话，请先清理子会话")
		return
	}
	store := sessions.StorageGovernance{DB: c.DB, Activity: writes.Queue}
	if err = store.CheckIdle(ctx, id); errors.Is(err, sessions.ErrHistoryBusy) {
		writeSearchProblem(w, 409, "会话正在运行中")
		return
	} else if err != nil {
		writeRunnerError(w, err)
		return
	}
	queue := chatqueue.Store{DB: c.DB, Postgres: c.Postgres}
	prior, err := queue.FenceWorkspaceCleanup(ctx, id)
	if errors.Is(err, chatqueue.ErrSessionDeleting) {
		writeSearchProblem(w, 409, "会话正在清理")
		return
	}
	if err != nil {
		writeRunnerError(w, err)
		return
	}

	var result struct {
		Deleted bool `json:"deleted"`
	}
	defer func() {
		if !result.Deleted {
			if err := queue.RestoreWorkspaceQueue(ctx, id, prior); err != nil {
				slog.Error("restore queue after storage deletion", "session_id", id, "error", err)
			}
		}
	}()
	idle, err := queue.IdleAfterRun(ctx, id, "", "")
	if err != nil {
		writeRunnerError(w, err)
		return
	}
	if !idle {
		writeSearchProblem(w, 409, "会话还有待处理的消息")
		return
	}
	if query == nil {
		writeSearchProblem(w, 503, "会话清理暂时不可用")
		return
	}
	err = query.SessionMaintenance(ctx, map[string]any{"operation": "delete", "session_id": id}, &result)
	if err != nil {
		writeRunnerError(w, err)
		return
	}
	if result.Deleted {
		if err := writer.ClearContents(false); err != nil {
			writeRunnerError(w, err)
			return
		}
	}
	writeHistoryJSON(w, 200, result)
}
