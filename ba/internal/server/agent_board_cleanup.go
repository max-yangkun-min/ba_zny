package server

import (
	"context"
	"errors"
	"net/http"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
)

func registerBoardCleanup(mux *http.ServeMux, runtime *chatRuntime, writes runner.HistoryWrites, c consumer.Consumer, query RunnerSessionMaintenanceQuery, bg *sessionBackground) {
	mux.HandleFunc("POST /api/internal/runner/board-cleanup", func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			SessionID    string `json:"session_id"`
			ProjectID    int64  `json:"project_id"`
			TaskID       int64  `json:"task_id"`
			Previous     *int64 `json:"previous_run_id"`
			CheckOnly    bool   `json:"check_only"`
			ConfirmDirty bool   `json:"confirm_dirty"`
		}
		if !decodeRunnerRequest(w, r, &input) {
			return
		}
		ctx := r.Context()
		b := func(n int) string { return sqlBind(c.Postgres, n) }
		var owner string
		if err := c.DB.QueryRowContext(ctx, `SELECT s.user_id FROM sessions s JOIN agent_board_task t ON t.session_id=s.id
			WHERE s.id=`+b(1)+` AND t.id=`+b(2)+` AND t.project_id=`+b(3), input.SessionID, input.TaskID, input.ProjectID).Scan(&owner); err != nil {
			writeRunnerError(w, err)
			return
		}
		result := map[string]any{"removed": false}
		err := withIdleWorkspace(ctx, input.SessionID, owner, runtime, writes, c, bg, true, false, func(*sessions.Writer) (bool, error) {
			if input.CheckOnly {
				return false, nil
			}
			err := query.SessionMaintenance(context.WithoutCancel(ctx), map[string]any{"operation": "board-cleanup", "session_id": input.SessionID,
				"project_id": input.ProjectID, "task_id": input.TaskID, "previous_run_id": input.Previous, "confirm_dirty": input.ConfirmDirty}, &result)
			return false, err
		})
		if errors.Is(err, sessions.ErrHistoryBusy) || errors.Is(err, chatqueue.ErrSessionDeleting) {
			http.Error(w, "任务会话仍有执行、排队消息或后台命令", http.StatusConflict)
			return
		}
		if err != nil {
			writeRunnerError(w, err)
			return
		}
		writeHistoryJSON(w, http.StatusOK, result)
	})
}
