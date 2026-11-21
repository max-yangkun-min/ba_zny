package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
)

type boardDispatch struct {
	TaskID      int64           `json:"task_id"`
	ProjectID   int64           `json:"project_id"`
	Previous    *int64          `json:"previous_run_id"`
	SessionID   string          `json:"session_id"`
	Actor       string          `json:"actor"`
	Message     string          `json:"message"`
	Instruction string          `json:"instruction"`
	Workspace   json.RawMessage `json:"workspace"`
}

var errBoardChanged = errors.New("任务已变更或已有执行，请刷新看板")
var errBoardShared = errors.New("项目的共享工作区正在执行另一项任务，请在结束后重试")

// Each legacy run-table row now only binds a card generation to a queue
// request. An empty outcome means the binding has not ended.
const boardRequest = "('board-task:' || r.task_id || ':' || r.generation)"

func (q queueBusiness) dispatchBoard(ctx context.Context, in boardDispatch) (int64, error) {
	b := func(n int) string { return sqlBind(q.store.Postgres, n) }
	tx, err := q.store.DB.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	var owner string
	projectLock := `SELECT user_id FROM agent_board_project WHERE id=` + b(1)
	if q.store.Postgres {
		projectLock += " FOR UPDATE"
	} else {
		if _, err := tx.ExecContext(ctx, "UPDATE agent_board_project SET updated_at=updated_at WHERE id=?", in.ProjectID); err != nil {
			return 0, err
		}
	}
	if err := tx.QueryRowContext(ctx, projectLock, in.ProjectID).Scan(&owner); err != nil {
		return 0, err
	}
	var active sql.NullInt64
	var sid, origin, solution, role, status string
	var unsettled bool
	err = tx.QueryRowContext(ctx, `SELECT t.active_run_id,COALESCE(t.session_id,''),COALESCE(t.origin_session_id,p.owner_session_id,''),
		COALESCE(t.solution_id,''),COALESCE(t.biz_role_id,''),t.status,
		COALESCE(r.state IN ('','queued','starting','running','stopping'),FALSE)
		FROM agent_board_task t JOIN agent_board_project p ON p.id=t.project_id
		LEFT JOIN agent_board_task_run r ON r.id=t.active_run_id
		JOIN sessions s ON s.id=`+b(1)+` AND s.user_id=p.user_id
		WHERE t.id=`+b(2)+` AND t.project_id=`+b(3)+` AND t.assignee_type='agent'
		AND EXISTS (SELECT 1 FROM agent_board_project_member m WHERE m.project_id=t.project_id AND m.user_id=`+b(4)+`)`,
		in.SessionID, in.TaskID, in.ProjectID, in.Actor).Scan(&active, &sid, &origin, &solution, &role, &status, &unsettled)
	if err != nil {
		return 0, err
	}
	if (in.Previous == nil) != !active.Valid || in.Previous != nil && *in.Previous != active.Int64 ||
		unsettled || (status != "todo" && status != "ended") || sid != "" && sid != in.SessionID {
		return 0, errBoardChanged
	}
	var workspace struct {
		Mode string `json:"mode"`
	}
	if err := json.Unmarshal(in.Workspace, &workspace); err != nil {
		return 0, err
	}
	sharedBusy := false
	if workspace.Mode == "shared_workspace" {
		rows, err := tx.QueryContext(ctx, `SELECT r.execution_json FROM agent_board_task_run r
			JOIN agent_board_task t ON t.active_run_id=r.id
			WHERE r.project_id=`+b(1)+` AND r.state IN ('','queued','starting','running','stopping')`, in.ProjectID)
		if err != nil {
			return 0, err
		}
		for rows.Next() {
			var raw string
			if err := rows.Scan(&raw); err != nil {
				rows.Close()
				return 0, err
			}
			var other struct {
				Mode string `json:"mode"`
			}
			if json.Unmarshal([]byte(raw), &other) != nil || other.Mode != "git_worktree" {
				sharedBusy = true
				break
			}
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return 0, err
		}
	}
	if sharedBusy && status == "ended" {
		return 0, errBoardShared
	}
	var generation int64
	if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(generation),0)+1 FROM agent_board_task_run WHERE task_id=`+b(1), in.TaskID).Scan(&generation); err != nil {
		return 0, err
	}
	request := fmt.Sprintf("board-task:%d:%d", in.TaskID, generation)
	if !sharedBusy {
		if err := q.store.EnqueueInputTx(ctx, tx, in.SessionID, request, in.Message, json.RawMessage(`{"queue_when_running":true,"headless":false,"mode":"executing"}`), chatqueue.InputMeta{InputKind: "system"}); err != nil {
			return 0, err
		}
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	var binding int64
	err = tx.QueryRowContext(ctx, `INSERT INTO agent_board_task_run
		(project_id,task_id,generation,state,instruction,session_id,solution_id,biz_role_id,origin_session_id,execution_json,created_at,updated_at)
		VALUES (`+b(1)+`,`+b(2)+`,`+b(3)+`,'',`+b(4)+`,`+b(5)+`,`+b(6)+`,`+b(7)+`,NULLIF(`+b(8)+`,''),`+b(9)+`,`+b(10)+`,`+b(11)+`) RETURNING id`,
		in.ProjectID, in.TaskID, generation, in.Instruction, in.SessionID, solution, role, origin, string(in.Workspace), now, now).Scan(&binding)
	if err != nil {
		return 0, err
	}
	result, err := tx.ExecContext(ctx, `UPDATE agent_board_task SET active_run_id=`+b(1)+`,session_id=`+b(2)+`,execution_json=`+b(3)+`,updated_at=`+b(4)+`
		WHERE id=`+b(5)+` AND assignee_type='agent' AND status=`+b(6)+` AND COALESCE(active_run_id,0)=`+b(7), binding, in.SessionID, string(in.Workspace), now, in.TaskID, status, active.Int64)
	if err != nil {
		return 0, err
	}
	if changed, err := result.RowsAffected(); err != nil || changed != 1 {
		return 0, errors.Join(err, errBoardChanged)
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO agent_board_session
		(project_id,session_id,session_type,label,solution_id,biz_role_id,created_at,board_task_id,board_task_origin_session_id)
		SELECT project_id,`+b(1)+`,'agent_board_task',title,`+b(2)+`,`+b(3)+`,`+b(4)+`,id,NULLIF(`+b(5)+`,'')
		FROM agent_board_task WHERE id=`+b(6)+`
		AND NOT EXISTS (SELECT 1 FROM agent_board_session WHERE session_id=`+b(7)+`)`, in.SessionID, solution, role, now, origin, in.TaskID, in.SessionID); err != nil {
		return 0, err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE sessions SET is_headless=FALSE WHERE id=`+b(1)+` AND is_headless`, in.SessionID); err != nil {
		return 0, err
	}
	if in.Instruction != "" {
		if _, err := tx.ExecContext(ctx, `INSERT INTO agent_board_task_event
			(project_id,task_id,session_id,source_id,kind,description,err_msg,actor,payload_json,created_at,run_id)
			VALUES (`+b(1)+`,`+b(2)+`,`+b(3)+`,`+b(4)+`,'rework_requested',`+b(5)+`,'',`+b(6)+`,'{}',`+b(7)+`,`+b(8)+`)`,
			in.ProjectID, in.TaskID, in.SessionID, fmt.Sprintf("rework-requested:%d", binding), in.Instruction, in.Actor, now, binding); err != nil {
			return 0, err
		}
	}
	var wake []string
	if sharedBusy {
		// The new card already exists. Persist a retryable terminal outcome
		// for its first dispatch without adding any input to the busy workspace.
		var execution boardExecution
		if err := execution.scan(tx.QueryRowContext(ctx, boardExecutionSelect+` WHERE r.id=`+b(1), binding)); err != nil {
			return 0, err
		}
		wake, err = execution.finish(ctx, tx, q.store, "", "failed", "", errBoardShared.Error(), true)
		if err != nil {
			return 0, err
		}
	} else {
		if err := q.store.ResumeBoardInputTx(ctx, tx, in.SessionID); err != nil {
			return 0, err
		}
		wake = []string{in.SessionID}
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	for _, sid := range wake {
		_ = q.notify(ctx, sid)
	}
	return binding, nil
}

type boardExecution struct {
	ID, Task, Project          int64
	SID, Title, Origin, Parent string
}

const boardExecutionSelect = `SELECT r.id,r.task_id,r.project_id,r.session_id,t.title,COALESCE(r.origin_session_id,t.origin_session_id,''),
	COALESCE(s.parent_session_id,'')
	FROM agent_board_task_run r JOIN agent_board_task t ON t.id=r.task_id AND t.active_run_id=r.id
	JOIN sessions s ON s.id=r.session_id
	JOIN agent_board_session bs ON bs.session_id=s.id AND bs.board_task_id=t.id `

func (x *boardExecution) scan(row *sql.Row) error {
	return row.Scan(&x.ID, &x.Task, &x.Project, &x.SID, &x.Title, &x.Origin, &x.Parent)
}

func (x boardExecution) finish(ctx context.Context, tx *sql.Tx, store chatqueue.Store, runID, status, summary, reason string, notify bool) ([]string, error) {
	b := func(n int) string { return sqlBind(store.Postgres, n) }
	now := time.Now().UTC().Format(time.RFC3339Nano)
	res, err := tx.ExecContext(ctx, `UPDATE agent_board_task_run SET state=`+b(1)+`,error=`+b(2)+`,updated_at=`+b(3)+`
		WHERE id=`+b(4)+` AND state IN ('','queued','starting','running','stopping')`, status, reason, now, x.ID)
	if err != nil {
		return nil, err
	}
	if n, err := res.RowsAffected(); err != nil || n == 0 {
		return nil, err
	}
	res, err = tx.ExecContext(ctx, `UPDATE agent_board_task SET status='ended',updated_at=`+b(1)+` WHERE id=`+b(2)+` AND active_run_id=`+b(3)+` AND status<>'archive'`, now, x.Task, x.ID)
	if err != nil {
		return nil, err
	}
	if n, err := res.RowsAffected(); err != nil || n == 0 {
		return nil, err
	}
	eventID := fmt.Sprintf("board-notify:%d:%d", x.Task, x.ID)
	kind := "run_failed"
	if status == "completed" {
		kind = "run_succeeded"
	}
	if status == "interrupted" || status == "cancelled" {
		kind = "stopped"
	}
	description := summary
	if description == "" {
		description = reason
	}
	errorText := ""
	if status == "failed" {
		errorText = reason
	}
	payload, _ := json.Marshal(map[string]string{"end_reason": reason, "execution_id": runID})
	_, err = tx.ExecContext(ctx, `INSERT INTO agent_board_task_event
		(project_id,task_id,session_id,source_id,kind,description,err_msg,actor,payload_json,created_at,run_id)
		VALUES (`+b(1)+`,`+b(2)+`,`+b(3)+`,`+b(4)+`,`+b(5)+`,`+b(6)+`,`+b(7)+`,'platform',`+b(8)+`,`+b(9)+`,`+b(10)+`)`,
		x.Project, x.Task, x.SID, eventID, kind, description, errorText, string(payload), now, x.ID)
	if err == nil && runID != "" {
		_, err = tx.ExecContext(ctx, `UPDATE session_run_waiters SET state='settled' WHERE session_id=`+b(1)+` AND run_id=`+b(2)+` AND owner=`+b(3)+` AND state='waiting'`, x.SID, runID, fmt.Sprintf("board:%d", x.ID))
	}
	if err != nil || !notify {
		return nil, err
	}
	var targets []string
	for _, target := range []string{x.Origin, x.Parent} {
		if target == "" || target == x.SID || len(targets) > 0 && target == targets[0] {
			continue
		}
		var allowed bool
		err = tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM sessions s
			JOIN agent_board_project_member m ON m.user_id=s.user_id
			WHERE s.id=`+b(1)+` AND m.project_id=`+b(2)+`)`, target, x.Project).Scan(&allowed)
		if err != nil {
			return nil, err
		}
		if !allowed {
			continue
		}
		source := sessions.InputSource{Kind: "board", EventID: eventID, SessionID: x.SID, ExecutionID: runID, ProjectID: x.Project, TaskID: fmt.Sprint(x.Task)}
		options, _ := json.Marshal(map[string]any{"queue_when_running": false, "input_source": source})
		message := fmt.Sprintf("看板任务 %s 已结束（%s）", x.Title, reason)
		if summary != "" {
			message += "\n" + summary
		}
		if err := store.EnqueueInputTx(ctx, tx, target, eventID, message, options, chatqueue.InputMeta{InputKind: "system"}); err != nil {
			return nil, err
		}
		targets = append(targets, target)
	}
	return targets, nil
}

func withBoardExecution(c consumer.Consumer, wake func(context.Context, string) error, update func(context.Context, string, string, bool) error) consumer.Consumer {
	store := chatqueue.Store{DB: c.DB, Postgres: c.Postgres}
	b := func(n int) string { return sqlBind(c.Postgres, n) }
	apply := c.ApplyTx
	c.ApplyTx = func(ctx context.Context, tx *sql.Tx, sid string, entry sessions.Entry, read func() (sessions.History, error)) error {
		if apply != nil {
			if err := apply(ctx, tx, sid, entry, read); err != nil {
				return err
			}
		}
		status := sessions.BusinessRunStatus(entry)
		if status == "" || status == "waiting_for_input" {
			return nil
		}
		var rid string
		_ = json.Unmarshal(entry.Extra["run_id"], &rid)
		if rid == "" {
			return nil
		}
		var x boardExecution
		err := x.scan(tx.QueryRowContext(ctx, boardExecutionSelect+` WHERE r.session_id=`+b(1)+`
			AND (r.runner_run_id=`+b(2)+` OR (r.state='' AND EXISTS (
			SELECT 1 FROM queued_chat_messages q WHERE q.session_id=r.session_id AND q.client_request_id=`+boardRequest+`
			AND q.execution_id=`+b(3)+` AND q.status IN ('claimed','consumed'))))`, sid, rid, rid))
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if entry.Kind == "run_start" {
			res, err := tx.ExecContext(ctx, `UPDATE agent_board_task_run SET runner_run_id=`+b(1)+` WHERE id=`+b(2)+` AND state='' AND runner_run_id IS NULL`, rid, x.ID)
			if err != nil {
				return err
			}
			if n, err := res.RowsAffected(); err != nil || n == 0 {
				return err
			}
			_, err = tx.ExecContext(ctx, `UPDATE agent_board_task SET status='running',updated_at=`+b(1)+` WHERE id=`+b(2)+` AND active_run_id=`+b(3)+` AND status <> 'archive'`, time.Now().UTC().Format(time.RFC3339Nano), x.Task, x.ID)
			return err
		}
		summary, reason := subagentConclusion(entry)
		_, err = x.finish(ctx, tx, store, rid, status, summary, reason, true)
		return err
	}
	after := c.AfterConsume
	c.AfterConsume = func(ctx context.Context, sid string, entries []sessions.Entry) error {
		for _, entry := range entries {
			status := sessions.BusinessRunStatus(entry)
			if status == "" || status == "waiting_for_input" {
				continue
			}
			var rid string
			_ = json.Unmarshal(entry.Extra["run_id"], &rid)
			var x boardExecution
			if err := x.scan(c.DB.QueryRowContext(ctx, boardExecutionSelect+` WHERE r.session_id=`+b(1)+` AND r.runner_run_id=`+b(2), sid, rid)); err != nil {
				continue
			}
			if entry.Kind == "run_end" {
				if x.Origin != "" {
					_ = wake(ctx, x.Origin)
				}
				if x.Parent != "" && x.Parent != x.Origin {
					_ = wake(ctx, x.Parent)
				}
			}
			if update != nil {
				_ = update(ctx, sid, rid, entry.Kind == "run_end")
			}
		}
		if after != nil {
			return after(ctx, sid, entries)
		}
		return nil
	}
	return c
}

func (q queueBusiness) settleUnstartedBoard(ctx context.Context, item chatqueue.Item, reason string) (bool, error) {
	if item.RequestID == nil || !strings.HasPrefix(*item.RequestID, "board-task:") {
		return false, nil
	}
	b := func(n int) string { return sqlBind(q.store.Postgres, n) }
	tx, err := q.store.DB.BeginTx(ctx, nil)
	if err != nil {
		return true, err
	}
	defer tx.Rollback()
	var x boardExecution
	err = x.scan(tx.QueryRowContext(ctx, boardExecutionSelect+` WHERE r.session_id=`+b(1)+` AND `+boardRequest+`=`+b(2)+` AND r.state=''`, item.SessionID, *item.RequestID))
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return true, err
	}
	changed, err := q.store.CancelUnstartedTx(ctx, tx, item, reason)
	if err != nil || !changed {
		return true, err
	}
	status := "failed"
	if reason == "cancelled" {
		status = "cancelled"
	}
	targets, err := x.finish(ctx, tx, q.store, "", status, "", reason, true)
	if err != nil {
		return true, err
	}
	if err := tx.Commit(); err != nil {
		return true, err
	}
	for _, sid := range targets {
		_ = q.notify(ctx, sid)
	}
	if q.boardUpdate != nil {
		_ = q.boardUpdate(ctx, item.SessionID, "", true)
	}
	return true, nil
}

func boardTaskSession(ctx context.Context, store chatqueue.Store, sid string) bool {
	if store.DB == nil {
		return false
	}
	var board bool
	// The stable session link exists before the first request reaches prepare.
	_ = store.DB.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM agent_board_session b
		JOIN agent_board_task t ON t.id=b.board_task_id WHERE b.session_id=`+sqlBind(store.Postgres, 1)+`
		AND t.assignee_type='agent')`, sid).Scan(&board)
	return board
}

func registerBoardDispatch(mux *http.ServeMux, runtime *chatRuntime) {
	mux.HandleFunc("POST /api/internal/runner/board-dispatch", func(w http.ResponseWriter, r *http.Request) {
		var in boardDispatch
		if !decodeRunnerRequest(w, r, &in) {
			return
		}
		id, err := runtime.business.dispatchBoard(r.Context(), in)
		if errors.Is(err, errBoardChanged) || errors.Is(err, errBoardShared) || errors.Is(err, chatqueue.ErrSessionDeleting) {
			http.Error(w, err.Error(), http.StatusConflict)
			return
		}
		if err != nil {
			writeRunnerError(w, err)
			return
		}
		writeHistoryJSON(w, http.StatusOK, map[string]int64{"run_id": id})
	})
	mux.HandleFunc("POST /api/internal/runner/board-stop", func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			SessionID string `json:"session_id"`
		}
		if !decodeRunnerRequest(w, r, &input) {
			return
		}
		if err := runtime.interruptSubagent(r.Context(), input.SessionID); err != nil {
			writeRunnerError(w, err)
			return
		}
		writeHistoryJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})
}
