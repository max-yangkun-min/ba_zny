package server

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
)

type preparingChat struct {
	session, request, run string
	cancel                context.CancelFunc
	sending               bool
	recordReplayFiles     bool
}

type chatRuntime struct {
	business         queueBusiness
	queue            runner.Redis
	key              []byte
	prepare          func(context.Context, any, any) error
	selectModelInput func(context.Context, any, any) error
	history          func(context.Context, string) (sessions.History, error)
	mu               sync.Mutex
	preparing        map[*preparingChat]struct{}
}

func chatRunID() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return "run_" + hex.EncodeToString(raw[:]), nil
}

func retainedSessionCapability(ctx context.Context, database *sql.DB, postgres bool, sid string) (bool, error) {
	replay, err := sessionReplayMetadata(ctx, database, postgres, sid)
	return replay.Status == "replay", err
}

func sessionReplayMetadata(ctx context.Context, database *sql.DB, postgres bool, sid string) (sessions.ReplayState, error) {
	var state sessions.ReplayState
	var replay sql.NullString
	err := database.QueryRowContext(ctx, "SELECT s.replay_state FROM sessions s WHERE s.id="+sqlBind(postgres, 1), sid).Scan(&replay)
	if errors.Is(err, sql.ErrNoRows) {
		return state, nil
	}
	if err != nil {
		return state, err
	}
	_ = json.Unmarshal([]byte(replay.String), &state)
	return state, nil
}

func retainedBinding(replay sql.NullString) bool {
	var state struct {
		Status string `json:"status"`
	}
	_ = json.Unmarshal([]byte(replay.String), &state)
	return state.Status == "replay"
}

func (c *chatRuntime) handlers() map[string]socketiogateway.BusinessHandler {
	result := map[string]socketiogateway.BusinessHandler{"chat:model": c.selectModel}
	for _, event := range []string{"chat:send", "chat:stop", "chat:compact"} {
		result[event] = func(ctx context.Context, id socketiogateway.Identity, args []any) (any, error) {
			invalid := map[string]any{"status": "error", "message": "Invalid payload"}
			if len(args) != 1 {
				return invalid, nil
			}
			raw, err := json.Marshal(args[0])
			if err != nil {
				return invalid, nil
			}
			var request struct {
				SessionID string `json:"session_id"`
				RunID     string `json:"chat_run_id"`
				RequestID string `json:"client_request_id"`
			}
			if json.Unmarshal(raw, &request) != nil || request.SessionID == "" || utf8.RuneCountInString(request.RequestID) > 128 || reservedNotificationRequest(request.RequestID) {
				return invalid, nil
			}
			if event == "chat:stop" && request.RunID == "" {
				var fields map[string]json.RawMessage
				_ = json.Unmarshal(raw, &fields)
				if value, exists := fields["chat_run_id"]; exists && string(value) != "null" {
					return invalid, nil
				}
			}
			level, err := c.business.writeAccess(ctx, id.UserID, request.SessionID)
			if err != nil {
				return nil, err
			}
			if level != "owner" {
				return map[string]any{"status": "error", "message": "Access denied"}, nil
			}
			if event != "chat:stop" && c.business.license != nil {
				if err := c.business.license(ctx, id); err != nil {
					return nil, err
				}
			}
			replay, err := sessionReplayMetadata(ctx, c.business.store.DB, c.business.store.Postgres, request.SessionID)
			if err != nil {
				return nil, err
			}
			if replay.Status == "replay" {
				_, _, native, err := c.business.nativeReplayTurn(ctx, request.SessionID, id.UserID)
				if err != nil && event != "chat:stop" {
					return nil, err
				}
				if !native {
					return nil, socketiogateway.ErrPythonBusiness
				}
				switch event {
				case "chat:stop":
					return c.stop(ctx, request.SessionID, request.RunID)
				case "chat:compact":
					return map[string]any{"status": "error", "message": "回放期间不能压缩对话"}, nil
				case "chat:send":
					var fields map[string]json.RawMessage
					_ = json.Unmarshal(raw, &fields)
					options := make(map[string]json.RawMessage)
					for _, key := range []string{"model", "context_attachments", "refs", "topic_asset_refs", "replay_decision", "headless"} {
						if value, exists := fields[key]; exists {
							options[key] = value
						}
					}
					requestID := request.RequestID
					if requestID == "" {
						requestID, err = chatRunID()
						if err != nil {
							return nil, err
						}
					}
					result, err := c.business.handlers()["chat:append"](ctx, id, []any{map[string]any{
						"session_id": request.SessionID, "client_request_id": requestID, "message": fields["message"], "options": options,
						"received_at": fields["received_at"], "time_zone": fields["time_zone"],
					}})
					response, _ := result.(map[string]any)
					if err != nil || response["status"] != "ok" {
						return result, err
					}
					return socketiogateway.PendingBusiness{Wait: func() (any, error) {
						return c.awaitReplayAdmission(ctx, request.SessionID, requestID)
					}}, nil
				}
			}
			if event == "chat:stop" {
				return c.stop(ctx, request.SessionID, request.RunID)
			}
			rid, err := chatRunID()
			if err != nil {
				return nil, err
			}
			workCtx, cancel := context.WithCancel(ctx)
			pending := &preparingChat{session: request.SessionID, request: request.RequestID, run: rid, cancel: cancel,
				recordReplayFiles: replay.RecordWorkspace}
			c.mu.Lock()
			if c.preparing == nil {
				c.preparing = map[*preparingChat]struct{}{}
			}
			c.preparing[pending] = struct{}{}
			c.mu.Unlock()
			return socketiogateway.PendingBusiness{Wait: func() (any, error) {
				defer cancel()
				defer func() { c.mu.Lock(); delete(c.preparing, pending); c.mu.Unlock() }()
				if err := refreshSessionAccessHost(c.business.workspace, request.SessionID, id.AccessHost); err != nil {
					return nil, err
				}
				if event == "chat:compact" {
					return c.compact(workCtx, id.UserID, request.SessionID, rid, pending)
				}
				return c.send(workCtx, id, request.SessionID, rid, raw, pending)
			}}, nil
		}
	}
	return result
}

func (c *chatRuntime) awaitReplayAdmission(ctx context.Context, sessionID, requestID string) (any, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		receipt, err := c.business.store.Prepared(ctx, sessionID, requestID)
		if err != nil {
			return nil, err
		}
		if receipt.ExecutionID != nil {
			return map[string]any{"status": "accepted", "chat_run_id": *receipt.ExecutionID}, nil
		}
		select {
		case <-ctx.Done():
			return map[string]any{"status": "queued", "client_request_id": requestID}, nil
		case <-tick.C:
		}
	}
}

func (c *chatRuntime) send(ctx context.Context, id socketiogateway.Identity, sid, rid string, raw json.RawMessage, pending *preparingChat) (any, error) {
	var payload map[string]json.RawMessage
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, err
	}
	inputMeta := extractPayloadInputMeta(payload)
	if _, exists := payload["received_at"]; !exists || string(payload["received_at"]) == "null" {
		if encodedReceivedAt, marshalErr := json.Marshal(inputMeta.ReceivedAt); marshalErr == nil {
			payload["received_at"] = encodedReceivedAt
			if updatedRaw, rawErr := json.Marshal(payload); rawErr == nil {
				raw = updatedRaw
			}
		}
	}
	if approval := payload["approve_plan"]; len(approval) > 0 && string(approval) != "null" {
		options := map[string]json.RawMessage{}
		for _, field := range []string{"approve_plan", "mode", "mode_override", "branch_tip", "whatif", "askuser_answer", "model", "input_kind", "received_at", "time_zone"} {
			if value, ok := payload[field]; ok {
				options[field] = value
			}
		}
		return c.business.handlers()["chat:append"](ctx, id, []any{map[string]any{
			"session_id": sid, "client_request_id": payload["client_request_id"], "message": payload["message"], "options": options,
		}})
	}
	modeOverride := payload["mode_override"]
	if mode := modeOverride; len(mode) > 0 && string(mode) != "null" {
		payload["mode"] = mode
		delete(payload, "mode_override")
		raw, _ = json.Marshal(payload)
	}
	state, err := c.business.control(ctx, sid)
	if err != nil {
		return nil, err
	}
	snapshot, err := c.business.store.Snapshot(ctx, sid)
	if err != nil {
		return nil, err
	}
	busy := state.Status == "running" || state.MaintenanceRunID != "" || (state.Busy && state.Status != "completed" && state.Status != "failed" && state.Status != "interrupted")
	var queueWhenRunning bool
	_ = json.Unmarshal(payload["queue_when_running"], &queueWhenRunning)
	var requestedMode string
	_ = json.Unmarshal(payload["mode"], &requestedMode)
	if busy && requestedMode == "executing" && len(modeOverride) > 0 {
		options := map[string]json.RawMessage{}
		for _, field := range []string{"mode", "model", "thinking_override", "reasoning_level", "input_kind", "received_at", "time_zone", "context_sources", "context_attachments", "refs", "topic_asset_refs", "whatif", "output_schema", "headless", "askuser_answer"} {
			if value, ok := payload[field]; ok {
				options[field] = value
			}
		}
		options["mode_override"] = modeOverride
		requestID := pending.request
		if requestID == "" {
			requestID = rid
		}
		return c.business.handlers()["chat:append"](ctx, id, []any{map[string]any{
			"session_id": sid, "client_request_id": requestID, "message": payload["message"], "options": options, "app_context": payload["app_context"],
		}})
	}
	if state.Source == "runner" && state.Status == "running" && state.RunID != "" && !queueWhenRunning {
		if text, ok := plainChatInput(payload); ok {
			requestID := pending.request
			if requestID == "" {
				requestID = rid
			}
			request := &requestID
			if rejection, err := c.business.checkNewInputModel(ctx, id, sid, requestID, explicitInputModel(payload)); err != nil || rejection != nil {
				return rejection, err
			}
			queued, err := c.business.enqueueWithMeta(ctx, sid, text, request, nil, inputMeta)
			if err != nil {
				return nil, err
			}
			for _, item := range queued.Items {
				if item.RequestID != nil && *item.RequestID == requestID {
					if item.Status != chatqueue.Delivering {
						if snapshot, err := c.business.deliver(ctx, sid, item.ID, item.Version); err != nil {
							// The accepted input remains in the durable queue if the run just ended.
							if snapshot.SessionID == "" {
								snapshot = queued
							}
							ack := queueAck("queued", snapshot, "")
							ack["running"] = busy
							return ack, nil
						}
					}
					return map[string]any{"status": "accepted", "chat_run_id": state.RunID}, nil
				}
			}
			return map[string]any{"status": "accepted", "chat_run_id": state.RunID}, nil
		}
	}
	if busy || snapshot.Paused && state.Status != "waiting_for_input" {
		if text, ok := queueableChatInput(payload); ok {
			if rejection, err := c.business.checkNewInputModel(ctx, id, sid, pending.request, explicitInputModel(payload)); err != nil || rejection != nil {
				return rejection, err
			}
			var request *string
			if pending.request != "" {
				request = &pending.request
			}
			snapshot, err = c.business.enqueueWithMeta(ctx, sid, text, request, nil, inputMeta)
			if err != nil {
				return nil, err
			}
			if c.business.broadcast != nil {
				_ = c.business.broadcast(ctx, "chat:queue:updated", sid, snapshot)
			}
			ack := queueAck("queued", snapshot, "")
			ack["running"] = busy
			return ack, nil
		}
		message := "会话正在执行任务，请稍后重试"
		if snapshot.Paused {
			message = "队列已暂停，请将消息加入队列或继续执行"
		}
		return map[string]any{"status": "error", "message": message}, nil
	}
	var prepared struct {
		Input    runner.ChatInput  `json:"input"`
		Env      map[string]string `json:"runtime_env"`
		Registry string            `json:"registry_token"`
		Answer   map[string]any    `json:"askuser_answer"`
	}
	if err = c.prepare(ctx, map[string]any{"session_id": sid, "user_id": id.UserID, "payload": raw, "bearer_token": id.Token, "registry_token": id.RegistryToken, "admission_log_seq": state.AdmissionLogSeq}, &prepared); err != nil {
		if ctx.Err() != nil {
			return map[string]any{"status": "cancelled"}, nil
		}
		return nil, err
	}
	history, err := c.history(ctx, sid)
	if err != nil {
		return nil, err
	}
	if prepared.Answer == nil && !(prepared.Input.ModeOverride == "executing" && sessions.LegacyPlanningPause(history)) {
		for _, question := range sessions.PendingQuestions(history) {
			if question.Answered || question.Legacy {
				continue
			}
			text := sessions.ExchangeInputText(prepared.Input.Message)
			if strings.TrimSpace(text) == "" {
				return map[string]any{"status": "error", "message": "请先回答等待确认的问题"}, nil
			}
			prepared.Answer = map[string]any{"tool_call_id": question.ToolCallID, "custom": map[string]string{"0": text}, "answer": text}
			break
		}
	}
	if err := touchSession(ctx, c.business.store.DB, c.business.store.Postgres, sid); err != nil {
		return nil, err
	}
	if prepared.Answer != nil {
		text, _ := prepared.Answer["answer"].(string)
		if text == "" {
			prepared.Answer["answer"] = sessions.ExchangeInputText(prepared.Input.Message)
		}
		call, _ := prepared.Answer["tool_call_id"].(string)
		resume := !boolValue(prepared.Input.Headless)
		receivedAt := strings.TrimSpace(prepared.Input.ReceivedAt)
		if receivedAt == "" {
			receivedAt = strings.TrimSpace(inputMeta.ReceivedAt)
		}
		timeZone := strings.TrimSpace(prepared.Input.TimeZone)
		if timeZone == "" {
			timeZone = strings.TrimSpace(inputMeta.TimeZone)
		}
		answer, err := PrepareRunnerAnswerWithMeta(
			ctx, c.business.workspace, c.queue, sid, id.UserID, call,
			prepared.Answer, rid, &resume,
			AnswerReceptionMeta{ReceivedAt: receivedAt, TimeZone: timeZone},
		)
		if err != nil {
			// These checks reject before appending an answer. Other failures may
			// occur after a durable write and must retain the unknown-result ACK.
			code, message := "", ""
			switch {
			case errors.Is(err, ErrNoPendingQuestion):
				code, message = "no_pending_question", "这个问题已结束，回答未提交，请刷新对话查看当前状态。"
			case errors.Is(err, ErrOldChildQuestion):
				code, message = "old_child_question", "上一次等待确认的问题状态已失效，请重新发起该步骤后再继续。"
			}
			if code != "" {
				log.Printf("socket_operation_rejected event=%q session=%q stage=%q kind=%q", "chat:send", sid, "prepare_answer", code)
				return map[string]any{"ok": false, "status": "error", "code": code, "message": message}, nil
			}
			return nil, err
		}
		rid = answer.RunID
		c.mu.Lock()
		pending.run, pending.sending = rid, true
		c.mu.Unlock()
		state.AdmissionLogSeq = answer.AdmissionLogSeq
		prepared.Input.BranchTip = answer.BranchTip
		prepared.Input.StartReason = "ask-user-resume"
		if answer.ReceivedAt != "" {
			prepared.Input.ReceivedAt = answer.ReceivedAt
		}
		if answer.TimeZone != "" {
			prepared.Input.TimeZone = answer.TimeZone
		}
	}
	prepared.Input.RecordWorkspaceSnapshots = pending.recordReplayFiles
	secrets, err := serviceauth.EncryptRuntimeSecrets(c.key, sid, rid, serviceauth.RuntimeSecrets{RuntimeEnv: prepared.Env, RegistryToken: prepared.Registry})
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	if ctx.Err() != nil {
		c.mu.Unlock()
		return map[string]any{"status": "cancelled"}, nil
	}
	pending.sending = true
	c.mu.Unlock()
	_, err = c.queue.SubmitRun(ctx, runner.RunRequest{SessionID: sid, UserID: id.UserID, RunID: rid, OriginSocketID: id.SocketID, Kind: "start", Input: &prepared.Input, RuntimeEnv: secrets, ExpectedAdmissionLogSeq: &state.AdmissionLogSeq})
	if err != nil {
		return nil, err
	}
	return map[string]any{"status": "accepted", "chat_run_id": rid}, nil
}

func extractPayloadInputMeta(payload map[string]json.RawMessage) chatqueue.InputMeta {
	var meta chatqueue.InputMeta
	_ = json.Unmarshal(payload["input_kind"], &meta.InputKind)
	_ = json.Unmarshal(payload["received_at"], &meta.ReceivedAt)
	_ = json.Unmarshal(payload["time_zone"], &meta.TimeZone)
	if meta.ReceivedAt == "" {
		meta.ReceivedAt = time.Now().UTC().Format(time.RFC3339)
	}
	return meta
}

func boolValue(value *bool) bool { return value != nil && *value }

func explicitInputModel(payload map[string]json.RawMessage) *string {
	var model *string
	_ = json.Unmarshal(payload["model"], &model)
	return model
}

func queueableChatInput(payload map[string]json.RawMessage) (string, bool) {
	var enabled bool
	_ = json.Unmarshal(payload["queue_when_running"], &enabled)
	if !enabled {
		return "", false
	}
	return plainChatInput(payload)
}

func plainChatInput(payload map[string]json.RawMessage) (string, bool) {
	var message string
	if json.Unmarshal(payload["message"], &message) != nil {
		var parts []struct {
			Type string  `json:"type"`
			Text *string `json:"text"`
		}
		if json.Unmarshal(payload["message"], &parts) != nil {
			return "", false
		}
		var text strings.Builder
		for _, part := range parts {
			if part.Type != "text" || part.Text == nil {
				return "", false
			}
			text.WriteString(*part.Text)
		}
		message = text.String()
	}
	if strings.TrimSpace(message) == "" {
		return "", false
	}
	options := map[string]json.RawMessage{}
	for _, key := range []string{"mode", "model", "thinking_override", "reasoning_level", "input_kind", "received_at", "time_zone"} {
		if value, ok := payload[key]; ok {
			options[key] = value
		}
	}
	rawOptions, _ := json.Marshal(options)
	if _, err := normalizeSendOptions(rawOptions); err != nil {
		return "", false
	}
	if value, ok := payload["compaction_ratio"]; ok && string(value) != "null" {
		var ratio float64
		if json.Unmarshal(value, &ratio) != nil || ratio < 0 || ratio >= 1 {
			return "", false
		}
	}
	for _, key := range []string{"context_attachments", "refs", "topic_asset_refs"} {
		if value, ok := payload[key]; ok {
			var items []json.RawMessage
			if string(value) == "null" || json.Unmarshal(value, &items) != nil || len(items) != 0 {
				return "", false
			}
		}
	}
	for _, key := range []string{"askuser_answer", "whatif", "replay_decision", "runtime_env", "app_context", "output_schema"} {
		if value, exists := payload[key]; exists && string(value) != "null" {
			return "", false
		}
	}
	var headless bool
	if value, exists := payload["headless"]; exists {
		if string(value) == "null" || json.Unmarshal(value, &headless) != nil {
			return "", false
		}
	}
	return message, !headless
}

func (c *chatRuntime) stop(ctx context.Context, sid, requested string) (any, error) {
	targets := map[string]bool{}
	requests := []string{}
	c.mu.Lock()
	for p := range c.preparing {
		if p.session == sid && (requested == "" || requested == p.run) {
			p.cancel()
			if p.sending {
				targets[p.run] = true
			}
			if p.request != "" {
				requests = append(requests, p.request)
			}
		}
	}
	c.mu.Unlock()
	for _, request := range requests {
		_ = clearQueueRequestContext(c.business.workspace, sid, request)
	}
	if requested != "" {
		targets[requested] = true
	} else {
		attempts, err := c.business.store.Attempts(ctx, sid)
		if err != nil {
			return nil, err
		}
		for _, item := range attempts {
			// A claimed input is the current run even before run_start is written.
			if item.ExecutionID != nil {
				targets[*item.ExecutionID] = true
			}
		}
		state, err := c.business.control(ctx, sid)
		if err != nil {
			return nil, err
		}
		if (state.Status == "running" || state.Status == "waiting_for_input") && state.RunID != "" {
			targets[state.RunID] = true
		}
		if state.MaintenanceRunID != "" {
			targets[state.MaintenanceRunID] = true
		}
	}
	for rid := range targets {
		if stopped, err := c.stopWaiting(ctx, sid, rid); err != nil {
			return nil, err
		} else if stopped {
			continue
		}
		commandID, err := chatRunID()
		if err != nil {
			return nil, err
		}
		payload, _ := json.Marshal(map[string]string{"run_id": rid})
		if _, err = c.queue.SendCommand(ctx, sid, runner.Command{ID: commandID, Kind: "StopRun", Payload: payload}); err != nil {
			return nil, err
		}
	}
	if len(targets) == 0 {
		return map[string]any{"status": "idle"}, nil
	}
	return map[string]any{"status": "stopping", "chat_run_id": requested}, nil
}

func (c *chatRuntime) compact(ctx context.Context, user, sid, rid string, pending *preparingChat) (any, error) {
	state, err := c.business.control(ctx, sid)
	if err != nil {
		return nil, err
	}
	if state.Status == "running" || state.MaintenanceRunID != "" || state.Busy {
		return map[string]any{"status": "error", "message": "会话正在执行其他操作，请稍后重试", "code": 409}, nil
	}
	var prepared struct {
		Input   runner.ChatInput `json:"input"`
		Status  string           `json:"status"`
		Message string           `json:"message"`
	}
	if err = c.prepare(ctx, map[string]any{"session_id": sid, "user_id": user, "manual_compaction": true}, &prepared); err != nil {
		return nil, err
	}
	if prepared.Status != "" {
		return map[string]any{"status": prepared.Status, "message": prepared.Message}, nil
	}
	c.mu.Lock()
	if ctx.Err() != nil {
		c.mu.Unlock()
		return map[string]any{"status": "cancelled"}, nil
	}
	pending.sending = true
	c.mu.Unlock()
	if err := touchSession(ctx, c.business.store.DB, c.business.store.Postgres, sid); err != nil {
		return nil, err
	}
	_, err = c.queue.SubmitRun(ctx, runner.RunRequest{SessionID: sid, UserID: user, RunID: rid, Kind: "start", Input: &prepared.Input, ExpectedAdmissionLogSeq: &state.AdmissionLogSeq})
	if err != nil {
		return nil, err
	}
	return map[string]any{"status": "accepted", "run_id": rid}, nil
}

func (c *chatRuntime) registerInternal(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/internal/runner/stage-steers", func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			SessionID string `json:"session_id"`
			UserID    string `json:"user_id"`
			RunID     string `json:"run_id"`
		}
		if !decodeRunnerRequest(w, r, &request) {
			return
		}
		level, err := c.business.access(r.Context(), request.UserID, request.SessionID)
		if err != nil {
			writeRunnerError(w, err)
			return
		}
		if level != "owner" || request.RunID == "" {
			http.Error(w, "Access denied", http.StatusForbidden)
			return
		}
		if err := c.business.stageSteers(r.Context(), request.SessionID, request.RunID); err != nil {
			writeRunnerError(w, err)
			return
		}
		writeHistoryJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	mux.HandleFunc("POST /api/internal/runner/stop", func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			SessionID string `json:"session_id"`
			RunID     string `json:"chat_run_id"`
		}
		if !decodeRunnerRequest(w, r, &request) {
			return
		}
		if request.SessionID == "" {
			http.Error(w, "session_id is required", http.StatusBadRequest)
			return
		}
		result, err := c.stop(r.Context(), request.SessionID, request.RunID)
		if err != nil {
			writeRunnerError(w, err)
			return
		}
		writeHistoryJSON(w, http.StatusOK, result)
	})
}
