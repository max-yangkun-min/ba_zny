package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runnerstream"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
)

var warnLegacySocketAppend sync.Once

type trustedPreparedProducerKey struct{}
type interactivePreparedProducerKey struct{}

type queueBusiness struct {
	boardUpdate    func(context.Context, string, string, bool) error
	readonly       func(context.Context, string) (bool, error)
	backendToken   func(string) bool
	store          chatqueue.Store
	access         runnerstream.Access
	broadcast      func(context.Context, string, string, any) error
	workspace      string
	license        func(context.Context, socketiogateway.Identity) error
	validateModel  func(context.Context, socketiogateway.Identity, string, *string) error
	notify         func(context.Context, string) error
	control        func(context.Context, string) (runnerControlState, error)
	controlHistory func(context.Context, string, sessions.History) (runnerControlState, error)
	command        func(context.Context, string, runner.Command) error
	reconcile      func(context.Context, string) error
}

func (q queueBusiness) handlers() map[string]socketiogateway.BusinessHandler {
	store, access, broadcast := q.store, q.access, q.broadcast

	handlers := map[string]socketiogateway.BusinessHandler{}
	for _, name := range []string{"chat:queue:list", "chat:queue:request", "chat:queue:update", "chat:queue:reorder", "chat:queue:cancel", "chat:append", "chat:queue:resume", "chat:queue:deliver"} {
		event := name
		handlers[event] = func(ctx context.Context, identity socketiogateway.Identity, args []any) (any, error) {
			invalid := map[string]any{"status": "error", "message": "Invalid payload"}
			if event == "chat:append" {
				// Validation happens before any enqueue, so this intent was rejected.
				invalid["status"] = "rejected"
			}
			if len(args) != 1 {
				return invalid, nil
			}
			raw, e := json.Marshal(args[0])
			if e != nil {
				return invalid, nil
			}
			var p struct {
				SessionID  string          `json:"session_id"`
				ItemID     string          `json:"item_id"`
				RequestID  string          `json:"client_request_id"`
				Message    json.RawMessage `json:"message"`
				Version    *int64          `json:"expected_version"`
				Revision   *int64          `json:"expected_revision"`
				OrderedIDs []string        `json:"ordered_ids"`
				Options    json.RawMessage `json:"options"`
				AppContext json.RawMessage `json:"app_context"`
				Resolution string          `json:"replay_resolution"`
				InputKind  string          `json:"input_kind"`
				ReceivedAt string          `json:"received_at"`
				TimeZone   string          `json:"time_zone"`
			}
			if e = json.Unmarshal(raw, &p); e != nil || p.SessionID == "" || reservedNotificationRequest(p.RequestID) {
				return invalid, nil
			}
			var messageText string
			legacyAppend := false
			switch event {
			case "chat:append":
				var flat map[string]json.RawMessage
				_ = json.Unmarshal(raw, &flat)
				if strings.TrimSpace(p.RequestID) == "" {
					_, hasRequestID := flat["client_request_id"]
					// Interactive browser JWT sessions have TrustedOwner=true; only
					// internal backend service callers (backendToken) are excluded here.
					trustedBackend := q.backendToken != nil && q.backendToken(identity.Token)
					var legacyText string
					if hasRequestID || !socketiogateway.IsPublicSocketEvent(ctx) || trustedBackend || len(flat) != 2 ||
						flat["session_id"] == nil || json.Unmarshal(p.Message, &legacyText) != nil || strings.TrimSpace(legacyText) == "" {
						return invalid, nil
					}
					legacyAppend = true
					// The legacy append steers a live run and starts one when idle.
					p.Options = json.RawMessage(`{"queue_when_running":false}`)
				} else if !textWithin(p.RequestID, 1, 128) {
					return invalid, nil
				}
				if approval := flat["approve_plan"]; len(approval) > 0 && string(approval) != "null" {
					options := map[string]json.RawMessage{}
					if len(p.Options) > 0 && string(p.Options) != "null" {
						if err := json.Unmarshal(p.Options, &options); err != nil {
							return invalid, nil
						}
					}
					for _, field := range []string{"approve_plan", "mode_override", "branch_tip", "whatif", "askuser_answer"} {
						if value, exists := flat[field]; exists {
							if _, duplicate := options[field]; duplicate {
								return invalid, nil
							}
							options[field] = value
						}
					}
					p.Options, _ = json.Marshal(options)
				}
				if p.Options, e = normalizeSendOptions(p.Options); e != nil {
					return invalid, nil
				}
				var options sendQueueOptions
				_ = json.Unmarshal(p.Options, &options)
				if options.ApprovePlan != nil {
					for _, field := range []string{"branch_tip", "whatif", "askuser_answer"} {
						if value, exists := flat[field]; exists && string(value) != "null" {
							return invalid, nil
						}
					}
				}
				if options.ApprovePlan != nil && (len(p.Message) == 0 || string(p.Message) == "null") {
					p.Message = json.RawMessage(`"确认计划并开始执行。"`)
				}
				if messageText, e = chatqueue.DisplayMessage(p.Message); e != nil {
					return invalid, nil
				}
				if len(p.Options) == 0 {
					p.Options = json.RawMessage(`{}`)
				}
				if p.Resolution != "" && p.Resolution != "keep_replay" && p.Resolution != "continue_replay" {
					return invalid, nil
				}
				if len(p.AppContext) > 0 && string(p.AppContext) != "null" {
					var captured map[string]any
					if len(p.AppContext) > 64*1024 || json.Unmarshal(p.AppContext, &captured) != nil || captured == nil {
						return invalid, nil
					}
				} else {
					p.AppContext = nil
				}

			case "chat:queue:request":
				if p.RequestID == "" || utf8.RuneCountInString(p.RequestID) > 128 {
					return invalid, nil
				}
			case "chat:queue:update", "chat:queue:deliver":
				if event == "chat:queue:update" {
					_ = json.Unmarshal(p.Message, &messageText)
				}
				if p.ItemID == "" || (event == "chat:queue:update" && messageText == "") || p.Version == nil || *p.Version < 1 {
					return invalid, nil
				}
			case "chat:queue:cancel":
				if p.ItemID == "" || (p.Version != nil && *p.Version < 1) {
					return invalid, nil
				}
			case "chat:queue:reorder":
				if p.Revision == nil || *p.Revision < 0 || p.OrderedIDs == nil {
					return invalid, nil
				}
			}
			checkAccess := access
			if event != "chat:queue:list" {
				checkAccess = q.writeAccess
			}
			level, e := checkAccess(ctx, identity.UserID, p.SessionID)
			if e != nil {
				return nil, e
			}
			if level != "owner" {
				return map[string]any{"status": "error", "code": "access_denied", "message": "Access denied"}, nil
			}
			if q.license != nil {
				if err := q.license(ctx, identity); err != nil {
					var upstream *auth.UpstreamError
					if event == "chat:append" && errors.As(err, &upstream) && upstream.Status == http.StatusForbidden {
						// A previous attempt may already have committed before its ACK
						// was lost. Stop local retries without claiming non-delivery.
						return map[string]any{"status": "error", "code": "license_denied", "message": "License unavailable or invalid"}, nil
					}
					return nil, err
				}
			}
			if legacyAppend {
				p.RequestID = "legacy-append-" + uuid.NewString()
			}
			if event == "chat:append" {
				var options sendQueueOptions
				_ = json.Unmarshal(p.Options, &options)
				if options.Answer != nil {
					previous, err := store.Prepared(ctx, p.SessionID, p.RequestID)
					if err != nil {
						return nil, err
					}
					if previous.Status != "accepted" {
						history, err := sessions.ReadRootHistoryAt(q.workspace, p.SessionID)
						if err != nil {
							return nil, err
						}
						call, _ := options.Answer["tool_call_id"].(string)
						found := false
						for _, question := range sessions.PendingQuestions(history) {
							if question.ToolCallID == call && !question.Answered && !question.Legacy {
								found = true
								break
							}
						}
						if !found {
							return map[string]any{"status": "rejected", "code": "no_pending_question", "message": "等待确认的问题已结束，请刷新后继续"}, nil
						}
					}
				}
			}
			needsLiveModel := true
			if event == "chat:append" {
				// A lost ACK must recover the immutable accepted intent, even if
				// playback has advanced or the current page has since changed.
				previous, err := store.Prepared(ctx, p.SessionID, p.RequestID)
				if err != nil {
					return nil, err
				}
				playback := false
				if previous.Status != "accepted" {
					playback, err = retainedSessionCapability(ctx, q.store.DB, q.store.Postgres, p.SessionID)
				}
				if err != nil {
					return nil, err
				}
				if playback {
					var options sendQueueOptions
					_ = json.Unmarshal(p.Options, &options)
					decision := p.Resolution
					if options.ReplayDecision != nil {
						decision = *options.ReplayDecision
					}
					state, turn, native, err := q.nativeReplayTurn(ctx, p.SessionID, identity.UserID)
					if err != nil {
						return nil, err
					}
					if native {
						if turn.Input != nil && state.OnMismatch == "ask" && decision == "" && !sessions.ReplayInputMatches(p.Message, turn.Input) {
							return map[string]any{"status": "decision_required", "client_request_id": p.RequestID,
								"replay_mismatch": map[string]any{"session_id": p.SessionID, "actual_message": messageText,
									"expected_message": sessions.ExchangeInputText(turn.Input)}}, nil
						}
						if decision == "keep_replay" && turn.Input != nil {
							decision = "keep_replay:" + turn.ID
							p.Resolution = decision
						}
						needsLiveModel = recordedReplayInput(p.Message, turn, decision) == nil
					}
				}
			}

			if event == "chat:append" && needsLiveModel {
				var options sendQueueOptions
				_ = json.Unmarshal(p.Options, &options)
				if rejection, err := q.checkNewInputModel(ctx, identity, p.SessionID, p.RequestID, options.Model); err != nil || rejection != nil {
					return rejection, err
				}
			}

			if event == "chat:append" || event == "chat:queue:deliver" || event == "chat:queue:resume" {
				if err := refreshSessionAccessHost(q.workspace, p.SessionID, identity.AccessHost); err != nil {
					return nil, err
				}
			}
			if event == "chat:queue:request" {
				r, e := store.Prepared(ctx, p.SessionID, p.RequestID)
				r.Options = nil
				return r, e
			}
			var snapshot chatqueue.Snapshot
			var notice string
			switch event {
			case "chat:append":
				if p.Options != nil && (identity.TrustedOwner || q.backendToken != nil && q.backendToken(identity.Token)) {
					ctx = context.WithValue(ctx, trustedPreparedProducerKey{}, identity.UserID)
					if identity.TrustedOwner {
						ctx = context.WithValue(ctx, interactivePreparedProducerKey{}, true)
					}
				}
				snapshot, notice, e = q.enqueueInputWithMeta(ctx, p.SessionID, p.Message, p.RequestID, p.Options, p.AppContext, p.Resolution, chatqueue.InputMeta{
					InputKind:  strings.TrimSpace(p.InputKind),
					ReceivedAt: strings.TrimSpace(p.ReceivedAt),
					TimeZone:   strings.TrimSpace(p.TimeZone),
				})
			case "chat:queue:deliver":
				snapshot, e = q.deliver(ctx, p.SessionID, p.ItemID, *p.Version)
			case "chat:queue:resume":
				snapshot, e = store.Pause(ctx, p.SessionID, false, nil, false)
			case "chat:queue:list":
				snapshot, e = store.Snapshot(ctx, p.SessionID)
			case "chat:queue:update":
				item, err := store.Item(ctx, p.SessionID, p.ItemID)
				if err == nil && item.RequestID != nil && strings.HasPrefix(*item.RequestID, "board-task:") {
					return map[string]any{"status": "error", "message": "请在看板上调整任务说明"}, nil
				}
				snapshot, e = store.Update(ctx, p.SessionID, p.ItemID, messageText, *p.Version)
			case "chat:queue:cancel":
				item, lookupErr := store.Item(ctx, p.SessionID, p.ItemID)
				if lookupErr != nil && !errors.Is(lookupErr, sql.ErrNoRows) {
					return nil, lookupErr
				}
				if lookupErr == nil && item.Status == chatqueue.Pending && (p.Version == nil || *p.Version == item.Version) {
					var handled bool
					handled, e = q.settleUnstartedBoard(ctx, item, "cancelled")
					if handled {
						if e == nil {
							snapshot, e = store.Snapshot(ctx, p.SessionID)
						}
						break
					}
				}
				snapshot, e = store.Cancel(ctx, p.SessionID, p.ItemID, p.Version)
				if e == nil && lookupErr == nil {
					if item.RequestID != nil {
						if err := clearQueueRequestContext(q.workspace, p.SessionID, *item.RequestID); err != nil {
							log.Printf("cancelled queue context cleanup deferred: session=%s error=%v", p.SessionID, err)
						}
					}
				}
			case "chat:queue:reorder":
				snapshot, e = store.Reorder(ctx, p.SessionID, *p.Revision, p.OrderedIDs)
			}
			var conflict *chatqueue.Conflict
			if errors.As(e, &conflict) {
				return queueAck("conflict", conflict.Snapshot, conflict.Message), nil
			}
			if e != nil {
				return nil, e
			}
			if legacyAppend {
				warnLegacySocketAppend.Do(func() {
					slog.Warn("Deprecated Socket.IO chat:append without client_request_id; supply a stable client_request_id")
				})
			}
			if event != "chat:queue:list" && broadcast != nil {
				if err := broadcast(ctx, "chat:queue:updated", p.SessionID, snapshot); err != nil {
					log.Printf("queue snapshot broadcast deferred: session=%s error=%v", p.SessionID, err)
					if notice == "" {
						notice = "队列已更新，但未能通知当前页面，请刷新确认。"
					}
				}
			}
			ack := queueAck("ok", snapshot, notice)
			if event == "chat:append" || event == "chat:queue:resume" {
				if q.notify != nil {
					if err := q.notify(ctx, p.SessionID); err != nil {
						log.Printf("queue dispatch notification deferred: session=%s error=%v", p.SessionID, err)
						if notice == "" {
							ack["message"] = "队列已更新，暂时无法确认何时开始处理。"
						}
					}
				}
				if event == "chat:append" && p.Options != nil {
					receipt, err := store.Prepared(ctx, p.SessionID, p.RequestID)
					if err != nil {
						log.Printf("queue receipt lookup failed after enqueue: session=%s error=%v", p.SessionID, err)
						ack["message"] = "消息已加入队列，但暂时无法读取提交回执。"
					} else {
						receipt.Options = nil
						ack["delivery"] = receipt
					}
				}
			}
			return ack, nil
		}
	}
	return handlers
}

func recordedReplayInput(message json.RawMessage, turn sessions.ReplaySlice, resolution string) json.RawMessage {
	if turn.Input == nil || resolution == "continue_replay" {
		return nil
	}
	if resolution == "keep_replay:"+turn.ID {
		return turn.Input
	}
	if sessions.ReplayInputMatches(message, turn.Input) {
		return message
	}
	return nil
}

func (q queueBusiness) nativeReplayTurn(ctx context.Context, sessionID, userID string) (sessions.ReplayState, sessions.ReplaySlice, bool, error) {
	var state sessions.ReplayState
	var turn sessions.ReplaySlice
	raw, err := sessions.ReadReplayState(ctx, q.store.DB, q.store.Postgres, sessionID, userID)
	if errors.Is(err, sql.ErrNoRows) {
		return state, turn, false, nil
	}
	if err != nil || len(raw) == 0 {
		return state, turn, false, err
	}
	if err := json.Unmarshal(raw, &state); err != nil {
		return state, turn, false, err
	}
	native := state.Status == "replay"
	if !native || state.NextSourceEntryID == nil {
		return state, turn, native, nil
	}
	if !state.Imported {
		if _, err := sessions.ReadReplayState(ctx, q.store.DB, q.store.Postgres, state.SourceSessionID, userID); err != nil {
			return state, turn, native, err
		}
	}
	history, err := sessions.ReadRootHistoryAt(sessions.ReplaySourceWorkspace(q.workspace, sessionID, state), state.SourceSessionID)
	if err == nil {
		if state.SourceBranchTip != "" {
			history.ActiveBranch = state.SourceBranchTip
		}
		turn, _ = history.ReplaySlice(*state.NextSourceEntryID)
	}
	return state, turn, native, err
}
func queueAck(status string, snapshot chatqueue.Snapshot, message string) map[string]any {
	v := map[string]any{"status": status, "session_id": snapshot.SessionID, "revision": snapshot.Revision, "paused": snapshot.Paused, "pause_reason": snapshot.PauseReason, "items": snapshot.Items}
	if message != "" {
		v["message"] = message
	}
	return v
}

func (q queueBusiness) enqueueWithMeta(ctx context.Context, sid, message string, request *string, options json.RawMessage, meta chatqueue.InputMeta) (chatqueue.Snapshot, error) {
	snapshot, err := q.store.EnqueueWithMeta(ctx, sid, message, request, options, meta)
	if err != nil || request == nil {
		return snapshot, err
	}
	active, err := q.store.RequestActive(ctx, sid, *request)
	if err != nil {
		return snapshot, err
	}
	return snapshot, updateQueueRequestContext(q.workspace, sid, *request, active)
}

func (q queueBusiness) enqueueInputWithMeta(ctx context.Context, sid string, message json.RawMessage, request string, options, captured json.RawMessage, resolution string, meta chatqueue.InputMeta) (chatqueue.Snapshot, string, error) {
	snapshot, err := q.store.EnqueueInputWithMeta(ctx, sid, request, message, options, captured, resolution, meta)
	if err != nil {
		return snapshot, "", err
	}
	active, err := q.store.RequestActive(ctx, sid, request)
	if err == nil {
		err = updateQueueRequestContext(q.workspace, sid, request, active)
	}
	if err != nil {
		log.Printf("queue context update failed after enqueue: session=%s error=%v", sid, err)
		return snapshot, "消息已加入队列，但未能更新关联资料的状态。", nil
	}
	return snapshot, "", nil
}

func (q queueBusiness) writeAccess(ctx context.Context, userID, sessionID string) (string, error) {
	level, err := q.access(ctx, userID, sessionID)
	if err != nil || level != "owner" {
		return level, err
	}
	if q.store.DB != nil {
		state, err := q.store.State(ctx, sessionID)
		if err != nil {
			return "", err
		}
		if state.PauseReason != nil && *state.PauseReason == chatqueue.DeletingChild {
			return "", nil
		}
	}
	if q.readonly == nil {
		return level, nil
	}
	readonly, err := q.readonly(ctx, sessionID)
	if err != nil || readonly {
		return "", err
	}
	return level, nil
}
