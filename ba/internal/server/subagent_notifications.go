package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
)

func queuedInputSource(item chatqueue.Item, raw json.RawMessage) *sessions.InputSource {
	if item.InputKind != "system" || item.RequestID == nil {
		return nil
	}
	var options struct {
		Source *sessions.InputSource `json:"input_source"`
	}
	_ = json.Unmarshal(raw, &options)
	if options.Source != nil && options.Source.EventID == *item.RequestID {
		return options.Source
	}
	return nil
}

func subagentParent(ctx context.Context, q interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}, postgres bool, sid string) (parent, name string, err error) {
	err = q.QueryRowContext(ctx, `SELECT p.id,c.subagent_name FROM sessions c
		JOIN sessions p ON p.id=c.parent_session_id AND p.user_id=c.user_id
		WHERE c.id=`+sqlBind(postgres, 1)+` AND c.subagent_readonly AND c.id NOT LIKE 'replay-child-%'`, sid).Scan(&parent, &name)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return
}

// The run output and reason are immutable fields of one run_end record. A
// repeat of the cursor transaction therefore produces the same queue intent.
func subagentConclusion(entry sessions.Entry) (summary, reason string) {
	var details struct {
		Status       string `json:"status"`
		FinishReason string `json:"finish_reason"`
		Output       string `json:"output"`
	}
	raw, _ := json.Marshal(entry.Extra)
	_ = json.Unmarshal(raw, &details)
	reason = details.Status
	if details.FinishReason != "" {
		reason += " / " + details.FinishReason
	}
	if details.Status == "completed" {
		summary = boundedSubagentText(details.Output)
	}
	return
}

func boundedSubagentText(s string) string {
	chars := []rune(strings.TrimSpace(s))
	if len(chars) > 200 {
		return string(chars[:199]) + "…"
	}
	return string(chars)
}

func enqueueSubagentNotice(ctx context.Context, tx *sql.Tx, store chatqueue.Store, parent, name, child, runID, requestID, summary, reason, status string) error {
	eventID := "subagent-notify:" + child + ":" + runID
	if runID == "" {
		eventID = "subagent-req-notify:" + child + ":" + requestID
	}
	source := sessions.InputSource{Kind: "subagent", EventID: eventID, SessionID: child, ExecutionID: runID, RequestID: requestID, Status: status}
	options, _ := json.Marshal(map[string]any{"queue_when_running": false, "batch_key": "subagent-notices", "input_source": source})
	text := fmt.Sprintf("子智能体 %s 已结束（%s）", name, reason)
	if summary != "" {
		text += "\n" + summary
	}
	return store.EnqueueInputTx(ctx, tx, parent, eventID, text, options, chatqueue.InputMeta{InputKind: "system"})
}

func withSubagentNotifications(c consumer.Consumer, wake func(context.Context, string) error) consumer.Consumer {
	store := chatqueue.Store{DB: c.DB, Postgres: c.Postgres}
	apply := c.ApplyTx
	c.ApplyTx = func(ctx context.Context, tx *sql.Tx, sid string, entry sessions.Entry, read func() (sessions.History, error)) error {
		if apply != nil {
			if err := apply(ctx, tx, sid, entry, read); err != nil {
				return err
			}
		}
		if entry.Kind != "run_end" {
			return nil
		}
		status := sessions.BusinessRunStatus(entry)
		if status == "" || status == "waiting_for_input" {
			return nil
		}
		parent, name, err := subagentParent(ctx, tx, c.Postgres, sid)
		if err != nil || parent == "" {
			return err
		}
		var runID string
		_ = json.Unmarshal(entry.Extra["run_id"], &runID)
		var requestID string
		// Only executions bound to a durable child input can notify its parent.
		err = tx.QueryRowContext(ctx, `SELECT client_request_id FROM queued_chat_messages
			WHERE session_id=`+sqlBind(c.Postgres, 1)+` AND execution_id=`+sqlBind(c.Postgres, 2)+`
			AND status IN ('claimed','consumed') AND client_request_id IS NOT NULL
			ORDER BY position,created_at,id LIMIT 1`, sid, runID).Scan(&requestID)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		summary, reason := subagentConclusion(entry)
		return enqueueSubagentNotice(ctx, tx, store, parent, name, sid, runID, requestID, summary, reason, status)
	}
	after := c.AfterConsume
	c.AfterConsume = func(ctx context.Context, sid string, entries []sessions.Entry) error {
		for _, entry := range entries {
			if entry.Kind == "run_end" && sessions.BusinessRunStatus(entry) != "" {
				if parent, _, err := subagentParent(ctx, c.DB, c.Postgres, sid); err == nil && parent != "" {
					_ = wake(ctx, parent)
				}
				break
			}
		}
		if after != nil {
			return after(ctx, sid, entries)
		}
		return nil
	}
	return c
}

// Settle a provably unstarted input before releasing its claim. The queue row
// and the parent's notification commit together.
func (q queueBusiness) settleUnstartedSubagent(ctx context.Context, item chatqueue.Item, reason string) (bool, error) {
	if item.RequestID == nil {
		return false, nil
	}
	if handled, err := q.settleUnstartedBoard(ctx, item, reason); handled || err != nil {
		return handled, err
	}
	parent, name, err := subagentParent(ctx, q.store.DB, q.store.Postgres, item.SessionID)
	if err != nil || parent == "" {
		return false, err
	}
	tx, err := q.store.DB.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	changed, err := q.store.CancelUnstartedTx(ctx, tx, item, reason)
	if err != nil || !changed {
		return true, err
	}
	status := "failed"
	if reason == "cancelled" {
		status = "cancelled"
	}
	if err = enqueueSubagentNotice(ctx, tx, q.store, parent, name, item.SessionID, "", *item.RequestID, "", reason, status); err != nil {
		return true, err
	}
	if err := tx.Commit(); err != nil {
		return true, err
	}
	_ = q.notify(ctx, parent)
	return true, nil
}

func reservedNotificationRequest(request string) bool {
	return strings.HasPrefix(request, "subagent-notify:") || strings.HasPrefix(request, "subagent-req-notify:") ||
		strings.HasPrefix(request, "bg-notify:") || strings.HasPrefix(request, "board-notify:") || strings.HasPrefix(request, "board-task:")
}
