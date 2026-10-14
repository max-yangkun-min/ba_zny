package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

// The queue ID remains the runner command receipt key. Redis acceptance alone
// never consumes an input; an uncertain delivery keeps the frozen attempt.
func (q queueBusiness) deliver(ctx context.Context, sid, id string, version int64) (chatqueue.Snapshot, error) {
	conflict := func(message string) (chatqueue.Snapshot, error) {
		snapshot, err := q.store.Snapshot(ctx, sid)
		if err != nil {
			return snapshot, err
		}
		return snapshot, &chatqueue.Conflict{Snapshot: snapshot, Message: message}
	}
	state, err := q.control(ctx, sid)
	if err != nil {
		return chatqueue.Snapshot{}, err
	}
	if state.Source != "runner" || state.Status != "running" || state.RunID == "" {
		return conflict("当前没有正在执行的任务，无法立即补充")
	}
	item, err := q.store.Item(ctx, sid, id)
	if errors.Is(err, sql.ErrNoRows) {
		return conflict("消息已不在等待列表中，请刷新后重试")
	}
	if err != nil {
		return chatqueue.Snapshot{}, err
	}
	if item.RequestID != nil {
		exists, err := queueRequestContextExists(q.workspace, sid, *item.RequestID)
		if err != nil {
			return chatqueue.Snapshot{}, err
		}
		if exists {
			return conflict("这条渠道消息需要在下一轮单独处理，不能立即补充")
		}
	}
	// Complete publication or record compensation even if the socket disconnects
	// after committing delivering. Bound this work independently of the caller.
	deliveryCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	snapshot, err := q.store.Deliver(deliveryCtx, sid, id, version, &state.RunID)
	if err != nil {
		return snapshot, err
	}
	item.Status, item.RunID, item.Error = chatqueue.Delivering, &state.RunID, nil
	item.Version++
	payload, err := json.Marshal(map[string]string{"run_id": state.RunID, "message": item.Content})
	if err == nil {
		err = q.command(deliveryCtx, sid, runner.Command{ID: item.ID, Kind: "AppendInput", Payload: payload})
	}
	if err != nil {
		message, rejected := "暂时无法确认消息是否已送达，正在重试", errors.Is(err, runner.ErrQueueFull)
		if rejected {
			message = "消息未能送达，请重试"
		}
		recoveryCtx, recoveryCancel := context.WithTimeout(context.WithoutCancel(deliveryCtx), 5*time.Second)
		defer recoveryCancel()
		snapshot, _, recoveryErr := q.store.RecoverAttempt(recoveryCtx, item, message, rejected)
		if recoveryErr != nil {
			return snapshot, recoveryErr
		}
		if q.broadcast != nil {
			_ = q.broadcast(recoveryCtx, "chat:queue:updated", sid, snapshot)
		}
		return snapshot, err
	}
	// The run may finish between the state read and the queue transition. Consume
	// its receipts first, then release only deliveries for that finished run.
	current, err := q.control(deliveryCtx, sid)
	if err != nil {
		return snapshot, err
	}
	if err := q.reconcile(deliveryCtx, sid); err != nil {
		return snapshot, err
	}
	if current.RunID != state.RunID || current.Status != "running" {
		return q.store.ReleaseDeliveries(deliveryCtx, sid, &state.RunID)
	}
	return q.store.Snapshot(deliveryCtx, sid)
}
