package server

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
)

func removeChildSessions(ctx context.Context, parentID string, reader *sessions.Reader, runtime *chatRuntime, writes runner.HistoryWrites, c consumer.Consumer, query RunnerSessionMaintenanceQuery, bg *sessionBackground) error {
	parent, err := reader.Get(ctx, parentID)
	if err != nil || parent == nil || parent.UserID == nil {
		return err
	}
	children, err := reader.Subagents(ctx, parentID, *parent.UserID)
	if err != nil {
		return err
	}
	for _, child := range children {
		if err := removeChildSession(ctx, child, runtime, writes, c, query, bg); err != nil {
			return fmt.Errorf("子智能体 %s 的会话尚未删除: %w", *child.SubagentName, err)
		}
	}
	return nil
}

func removeChildSession(ctx context.Context, child sessions.Session, runtime *chatRuntime, writes runner.HistoryWrites, c consumer.Consumer, query RunnerSessionMaintenanceQuery, bg *sessionBackground) error {
	user := ""
	if child.UserID != nil {
		user = *child.UserID
	}
	return withIdleWorkspace(ctx, child.ID, user, runtime, writes, c, bg,
		child.SubagentIsolation != nil && *child.SubagentIsolation == "worktree", true,
		func(writer *sessions.Writer) (bool, error) {
			var result struct {
				Deleted bool `json:"deleted"`
			}
			request := map[string]any{"operation": "delete", "session_id": child.ID, "subagent_cleanup": true}
			if err := query.SessionMaintenance(ctx, request, &result); err != nil {
				return false, err
			}
			if !result.Deleted {
				return false, errors.New("未能删除子会话")
			}
			return true, writer.ClearContents(false)
		})
}

func withIdleWorkspace(ctx context.Context, sid, user string, runtime *chatRuntime, writes runner.HistoryWrites, c consumer.Consumer, bg *sessionBackground, checkBackground, stop bool, perform func(*sessions.Writer) (bool, error)) error {
	q := runtime.business
	prior, err := q.store.FenceWorkspaceCleanup(ctx, sid)
	if err != nil {
		return err
	}
	deleted := false
	defer func() {
		if !deleted {
			restore, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
			defer cancel()
			_ = q.store.RestoreWorkspaceQueue(restore, sid, prior)
			_ = q.notify(restore, sid)
		}
	}()
	if stop {
		if err := runtime.interruptSubagent(ctx, sid); err != nil {
			return err
		}
	}
	stopCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	ticker := time.NewTicker(50 * time.Millisecond)
	defer ticker.Stop()
	var writer *sessions.Writer
	for {
		writer, err = writes.Open(stopCtx, sid)
		if !errors.Is(err, sessions.ErrHistoryBusy) {
			break
		}
		select {
		case <-stopCtx.Done():
			return sessions.ErrHistoryBusy
		case <-ticker.C:
		}
	}
	if err != nil {
		return err
	}
	defer writer.Close()
	if err = c.Consume(ctx, sid); err != nil {
		return err
	}
	entries, err := writer.Entries()
	if err != nil {
		return err
	}
	control := sessions.ActiveBusinessRun(sessions.HistoryFromEntries(entries))
	if control != nil && (control.Kind != "run_end" || sessions.BusinessRunStatus(*control) == "waiting_for_input") {
		return sessions.ErrHistoryBusy
	}
	if stop {
		if err = q.cancelUnstartedClaims(ctx, sid, sessions.HistoryFromEntries(entries)); err != nil {
			return err
		}
	}
	lease, err := writes.Queue.LeaseOwner(ctx, sid)
	if err != nil {
		return err
	}
	idle, err := q.store.IdleAfterRun(ctx, sid, "", "")
	if err != nil {
		return err
	}
	if lease != "" || !idle {
		return sessions.ErrHistoryBusy
	}
	if checkBackground {
		service, _, err := bg.service(ctx, backgroundRequest{SessionID: sid, UserID: user}, false)
		if err != nil {
			return err
		}
		tasks, err := service.List(ctx, false)
		if err != nil {
			return err
		}
		registered, err := runner.BackgroundTasksForSession(bg.versions.workspace, sid)
		if err != nil {
			return err
		}
		for _, task := range registered {
			completion, _, err := bg.observe(ctx, task)
			if err != nil {
				return sessions.ErrHistoryBusy
			}
			tasks = append(tasks, map[string]any{"status": completion.Status})
		}
		for _, task := range tasks {
			switch task["status"] {
			case "succeeded", "failed", "cancelled", "lost":
			default:
				return sessions.ErrHistoryBusy
			}
		}
	}
	deleted, err = perform(writer)
	return err
}

func (q queueBusiness) cancelUnstartedClaims(ctx context.Context, id string, history sessions.History) error {
	attempts, err := q.store.Attempts(ctx, id)
	if err != nil {
		return err
	}
	for _, item := range attempts {
		if item.Status != chatqueue.Claimed || item.ExecutionID == nil {
			continue
		}
		started, _, _, _ := queueAttemptHistory(history, *item.ExecutionID)
		if !started {
			if _, err := q.settleUnstartedSubagent(ctx, item, "cancelled"); err != nil {
				return err
			}
		}
	}
	return nil
}

// cancelUnstarted also covers a queue claim that has not reached run_start.
// Holding the existing session writer prevents admission while it is settled.
func (q queueBusiness) cancelUnstarted(ctx context.Context, id string) error {
	writer, err := sessions.OpenWriter(q.workspace, id, nil)
	if errors.Is(err, sessions.ErrHistoryBusy) {
		return nil
	}
	if err != nil {
		return err
	}
	defer writer.Close()
	entries, err := writer.Entries()
	if err != nil {
		return err
	}
	return q.cancelUnstartedClaims(ctx, id, sessions.HistoryFromEntries(entries))
}
