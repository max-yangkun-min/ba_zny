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
	if item.NextTurnOnly {
		return conflict("这条渠道消息需要在下一轮单独处理，不能立即补充")
	}
	if item.RequestID != nil {
		receipt, err := q.store.Prepared(ctx, sid, *item.RequestID)
		if err != nil {
			return chatqueue.Snapshot{}, err
		}
		if len(receipt.AppContext) > 0 {
			return conflict("这条输入的页面资料需要在下一轮处理")
		}
		exists, err := queueRequestContextExists(q.workspace, sid, *item.RequestID)
		if err != nil {
			return chatqueue.Snapshot{}, err
		}
		if exists {
			return conflict("这条渠道消息需要在下一轮单独处理，不能立即补充")
		}
	}
	// Build and validate before claiming delivery. A deterministic input
	// restriction must leave the waiting item editable and cancellable.
	item.RunID = &state.RunID
	payload, err := q.supplementPayload(ctx, item)
	if err != nil {
		return chatqueue.Snapshot{}, err
	}
	deliveryCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	snapshot, err := q.store.Deliver(deliveryCtx, sid, id, version, &state.RunID)
	if err != nil {
		return snapshot, err
	}
	item.Status, item.RunID, item.Error = chatqueue.Delivering, &state.RunID, nil
	item.Version++
	err = q.command(deliveryCtx, sid, runner.Command{ID: item.ID, Kind: "AppendInput", Payload: payload})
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

// Build both initial deliveries and retries from the same immutable request.
func (q queueBusiness) supplementPayload(ctx context.Context, item chatqueue.Item) (json.RawMessage, error) {
	if item.NextTurnOnly {
		return nil, errors.New("这条渠道消息需要在下一轮单独处理，不能立即补充")
	}
	values := map[string]any{"run_id": *item.RunID, "message": item.Content}
	meta := chatqueue.InputMeta{
		InputKind:  item.InputKind,
		ReceivedAt: item.ReceivedAt,
		TimeZone:   item.TimeZone,
	}
	if item.RequestID != nil {
		values["client_request_id"] = *item.RequestID
		receipt, err := q.store.Prepared(ctx, item.SessionID, *item.RequestID)
		if err != nil {
			return nil, err
		}
		if len(receipt.AppContext) > 0 {
			return nil, errors.New("这条输入的页面资料需要在下一轮处理")
		}
		var intent sendQueueOptions
		if len(receipt.Options) > 0 && json.Unmarshal(receipt.Options, &intent) != nil {
			return nil, errors.New("invalid input options")
		}
		if intent.Answer != nil || intent.WhatIf != nil || intent.ReplayDecision != nil || len(intent.Refs) > 0 || len(intent.TopicAssetRefs) > 0 || intent.OutputSchema != nil {
			return nil, errors.New("这条输入需要在下一轮处理")
		}

		if source := queuedInputSource(item, receipt.Options); source != nil {
			values["input_source"] = source
		}

		message, err := receipt.CurrentMessage(item.Content)
		if err != nil {
			return nil, err
		}
		values["message"] = message

		var options struct {
			InputKind   string          `json:"input_kind"`
			ReceivedAt  string          `json:"received_at"`
			TimeZone    string          `json:"time_zone"`
			Sources     json.RawMessage `json:"context_sources"`
			Attachments json.RawMessage `json:"context_attachments"`
		}
		if len(receipt.Options) > 0 {
			if err := json.Unmarshal(receipt.Options, &options); err != nil {
				return nil, err
			}
		}
		if options.InputKind != "" {
			meta.InputKind = options.InputKind
		}
		if options.ReceivedAt != "" {
			meta.ReceivedAt = options.ReceivedAt
		}
		if options.TimeZone != "" {
			meta.TimeZone = options.TimeZone
		}
		if len(options.Sources) > 0 {
			values["context_sources"] = options.Sources
		}
		if len(options.Attachments) > 0 {
			values["context_attachments"] = options.Attachments
		}
	}
	if meta.ReceivedAt == "" && item.CreatedAt != "" {
		meta.ReceivedAt = item.CreatedAt
	}
	if meta.InputKind != "" {
		values["input_kind"] = meta.InputKind
	}
	if meta.ReceivedAt != "" {
		values["received_at"] = meta.ReceivedAt
	}
	if meta.TimeZone != "" {
		values["time_zone"] = meta.TimeZone
	}
	return json.Marshal(values)
}

// stageSteers transfers eligible pending steers to a run that already owns the
// session writer. It can also republish an immutable attempt after a crash
// between marking delivery and sending the command.
func (q queueBusiness) stageSteers(ctx context.Context, sid, runID string) error {
	snapshot, err := q.store.Snapshot(ctx, sid)
	if err != nil || snapshot.Paused {
		return err
	}
	for _, item := range snapshot.Items {
		if item.RequestID == nil || item.NextTurnOnly {
			continue
		}
		if item.Status != chatqueue.Pending && (item.Status != chatqueue.Delivering || item.RunID == nil || *item.RunID != runID) {
			continue
		}
		receipt, err := q.store.Prepared(ctx, sid, *item.RequestID)
		if err != nil {
			return err
		}
		if !autoSteer(receipt) {
			continue
		}
		if item.Status == chatqueue.Pending {
			if _, err = q.store.Deliver(ctx, sid, item.ID, item.Version, &runID); err != nil {
				var conflict *chatqueue.Conflict
				if !errors.As(err, &conflict) {
					return err
				}
				// The normal dispatcher can race us once the answer run
				// starts. Resend only if it claimed the same delivery.
				item, err = q.store.Item(ctx, sid, item.ID)
				if errors.Is(err, sql.ErrNoRows) {
					continue
				}
				if err != nil {
					return err
				}
				if item.Status != chatqueue.Delivering || item.RunID == nil || *item.RunID != runID {
					continue
				}
			}
		}
		item.RunID = &runID
		payload, err := q.supplementPayload(ctx, item)
		if err != nil {
			return err
		}
		if err = q.command(ctx, sid, runner.Command{ID: item.ID, Kind: "AppendInput", Payload: payload}); err != nil {
			return err
		}
	}
	return nil
}

func autoSteer(receipt chatqueue.Receipt) bool {
	var options sendQueueOptions
	if json.Unmarshal(receipt.Options, &options) != nil {
		return false
	}
	return len(receipt.AppContext) == 0 && options.Answer == nil && options.WhatIf == nil &&
		options.ReplayDecision == nil && len(options.Refs) == 0 && len(options.TopicAssetRefs) == 0 &&
		options.OutputSchema == nil && options.QueueWhenRunning != nil && !*options.QueueWhenRunning
}
