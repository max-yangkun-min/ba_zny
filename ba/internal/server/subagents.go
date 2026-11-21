package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type subagentTarget struct {
	Kind        string `json:"kind"`
	SessionID   string `json:"session_id"`
	Name        string `json:"name"`
	ExecutionID string `json:"execution_id"`
	RequestID   string `json:"request_id"`
	TaskID      string `json:"task_id"`
	Nonce       string `json:"nonce"`
}

type subagentQueueRef struct {
	child       sessions.Session
	requestID   string
	executionID string
}

type subagentResult struct {
	Ref         string `json:"ref"`
	State       string `json:"state"`
	ExecutionID string `json:"execution_id,omitempty"`
	Summary     string `json:"summary,omitempty"`
	EndReason   string `json:"end_reason,omitempty"`
	Error       string `json:"error,omitempty"`
}

func resolveSubagent(children []sessions.Session, target subagentTarget) (sessions.Session, error) {
	if (target.SessionID == "") == (target.Name == "") {
		return sessions.Session{}, errors.New("session_id 与 name 必须二选一")
	}
	name := strings.TrimPrefix(strings.TrimSpace(target.Name), "/root/")
	if strings.Contains(name, "/") {
		return sessions.Session{}, errors.New("子智能体名称只能包含一层")
	}
	for _, child := range children {
		if child.ID == target.SessionID || child.SubagentName != nil && *child.SubagentName == "/root/"+name {
			return child, nil
		}
	}
	return sessions.Session{}, errors.New("找不到当前会话的直属子智能体")
}

func (q queueBusiness) bindSubagentWait(ctx context.Context, child sessions.Session, target subagentTarget) (subagentQueueRef, error) {
	ref := subagentQueueRef{child: child, requestID: target.RequestID, executionID: target.ExecutionID}
	b := func(n int) string { return sqlBind(q.store.Postgres, n) }
	if target.RequestID == "" {
		query := "SELECT client_request_id FROM queued_chat_messages WHERE session_id=" + b(1) + " AND client_request_id IS NOT NULL"
		args := []any{child.ID}
		if target.ExecutionID != "" {
			query += " AND (execution_id=" + b(2) + " OR target_run_id=" + b(3) + ")"
			args = append(args, target.ExecutionID, target.ExecutionID)
		}
		err := q.store.DB.QueryRowContext(ctx, query+" ORDER BY created_at DESC,id DESC LIMIT 1", args...).Scan(&ref.requestID)
		if errors.Is(err, sql.ErrNoRows) {
			return ref, errors.New("找不到子智能体的执行请求")
		}
		if err != nil {
			return ref, err
		}
	}
	receipt, err := q.store.Prepared(ctx, child.ID, ref.requestID)
	if err != nil {
		return ref, err
	}
	if receipt.Status != "accepted" || (target.ExecutionID != "" && (receipt.ExecutionID == nil || *receipt.ExecutionID != target.ExecutionID)) {
		return ref, errors.New("找不到匹配的子智能体执行请求")
	}
	return ref, nil
}

func (q queueBusiness) subagentResult(ctx context.Context, ref subagentQueueRef) (subagentResult, error) {
	result := subagentResult{Ref: *ref.child.SubagentName, State: "running"}
	receipt, err := q.store.Prepared(ctx, ref.child.ID, ref.requestID)
	if err != nil {
		return result, err
	}
	if receipt.Status != "accepted" {
		result.State, result.Error = "ended", "请求已删除"
		return result, nil
	}
	if receipt.QueueStatus == chatqueue.Cancelled {
		result.State, result.EndReason = "ended", "cancelled"
		item, err := q.store.Item(ctx, ref.child.ID, receipt.ItemID)
		if err == nil && item.Error != nil {
			result.EndReason = *item.Error
		}
		return result, err
	}
	result.ExecutionID = ref.executionID
	if result.ExecutionID == "" && receipt.ExecutionID != nil {
		result.ExecutionID = *receipt.ExecutionID
	}
	if result.ExecutionID == "" {
		return result, nil
	}
	terminal, err := consumer.ReadRunTerminal(ctx, q.store.DB, q.store.Postgres, ref.child.ID, result.ExecutionID)
	if err != nil || terminal == nil || terminal.Status == "waiting_for_input" {
		return result, err
	}
	result.State, result.EndReason = "ended", terminal.Status
	entry, err := sessions.ReadRunResultAt(q.workspace, ref.child.ID, result.ExecutionID)
	if entry != nil {
		result.Summary, result.EndReason = subagentConclusion(*entry)
	}
	return result, err
}

func (q queueBusiness) waitSubagents(ctx context.Context, targets []subagentTarget, children []sessions.Session, seconds float64, background *sessionBackground, sid, user string) (map[string]any, error) {
	if len(targets) == 0 || len(targets) > 32 || seconds < 0 || seconds > 60 {
		return nil, errors.New("targets 需要 1–32 个目标，等待时间为 0–60 秒")
	}
	type waitRef struct {
		agent subagentQueueRef
		task  runner.BackgroundTask
	}
	refs := make([]waitRef, 0, len(targets))
	for _, target := range targets {
		switch target.Kind {
		case "command":
			ref, err := runner.ReadBackgroundTask(q.workspace, sid, target.TaskID)
			if err != nil || ref.UserID != user {
				return nil, errors.New("找不到当前会话的后台任务")
			}
			if target.Nonce != "" && target.Nonce != ref.RunNonce {
				return nil, errors.New("后台任务 nonce 不匹配")
			}
			refs = append(refs, waitRef{task: ref})
		case "agent":
			child, err := resolveSubagent(children, target)
			if err != nil {
				return nil, err
			}
			ref, err := q.bindSubagentWait(ctx, child, target)
			if err != nil {
				return nil, err
			}
			refs = append(refs, waitRef{agent: ref})
		default:
			return nil, errors.New("kind 必须是 agent 或 command")
		}
	}
	deadline, cancel := context.WithTimeout(ctx, time.Duration(seconds*float64(time.Second)))
	defer cancel()
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	items := make([]subagentResult, len(refs))
	for {
		allEnded := true
		for i, ref := range refs {
			if items[i].State == "ended" {
				continue
			}
			if ref.task.TaskID != "" {
				item, err := background.waitResult(deadline, ref.task)
				if err != nil {
					return nil, err
				}
				items[i] = item
			} else {
				item, err := q.subagentResult(ctx, ref.agent)
				if err != nil {
					return nil, err
				}
				items[i] = item
			}
			allEnded = allEnded && items[i].State == "ended"
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if allEnded {
			return map[string]any{"items": items, "timed_out": false}, nil
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-deadline.Done():
			return map[string]any{"items": items, "timed_out": true}, nil
		case <-ticker.C:
		}
	}
}

func registerSubagentTools(mux *http.ServeMux, reader *sessions.Reader, runtime *chatRuntime, query *serverapi.Client, background *sessionBackground) {
	mux.HandleFunc("POST /api/internal/runner/subagents/{operation}", func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			SessionID string          `json:"session_id"`
			UserID    string          `json:"user_id"`
			Arguments json.RawMessage `json:"arguments"`
		}
		if !decodeRunnerRequest(w, r, &request) {
			return
		}
		ctx := r.Context()
		parent, err := reader.Get(ctx, request.SessionID)
		if err != nil {
			writeRunnerError(w, err)
			return
		}
		operation := r.PathValue("operation")
		if parent == nil || !sessions.IsSessionOwner(parent.UserID, request.UserID) ||
			retainedBinding(sql.NullString{String: string(parent.ReplayState)}) ||
			(operation != "wait" && (parent.ParentSessionID != nil || parent.IsHeadless)) {
			http.Error(w, "当前会话无法使用子智能体工具", http.StatusForbidden)
			return
		}
		if operation != "wait" && boardTaskSession(r.Context(), runtime.business.store, parent.ID) {
			http.Error(w, "看板智能体不能派生或控制子智能体", http.StatusForbidden)
			return
		}
		q := runtime.business
		if operation == "spawn_agent" {
			var args struct {
				Task          string `json:"task"`
				HistoryPolicy string `json:"history_policy"`
			}
			if err = json.Unmarshal(request.Arguments, &args); err != nil {
				http.Error(w, "无效的子智能体创建参数", http.StatusBadRequest)
				return
			}
			var child struct {
				ID        string `json:"session_id"`
				Name      string `json:"name"`
				Workspace string `json:"workspace_path"`
				Branch    string `json:"branch,omitempty"`
				Created   bool   `json:"created"`
			}
			err = query.PrepareSubagent(ctx, map[string]any{
				"session_id": parent.ID, "user_id": request.UserID, "intent": request.Arguments,
			}, &child)
			if err != nil {
				var upstream *serverapi.StatusError
				if errors.As(err, &upstream) && upstream.Code < 500 {
					if upstream.Code == http.StatusConflict {
						var conflict struct {
							Detail map[string]string `json:"detail"`
						}
						if json.Unmarshal([]byte(upstream.Body), &conflict) == nil && conflict.Detail["session_id"] != "" {
							existing, _ := reader.Get(ctx, conflict.Detail["session_id"])
							if existing != nil && existing.ParentSessionID != nil && *existing.ParentSessionID == parent.ID &&
								sessions.IsSessionOwner(existing.UserID, request.UserID) {
								conflict.Detail["state"] = "ended"
								if ref, err := q.bindSubagentWait(ctx, *existing, subagentTarget{}); err == nil {
									if result, err := q.subagentResult(ctx, ref); err == nil {
										conflict.Detail["state"] = result.State
									}
								}
								writeHistoryJSON(w, http.StatusConflict, conflict)
								return
							}
						}
					}
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(upstream.Code)
					_, _ = w.Write([]byte(upstream.Body))
				} else {
					writeRunnerError(w, err)
				}
				return
			}
			requestID := "spawn-init:" + child.ID
			receipt, err := q.store.Prepared(ctx, child.ID, requestID)
			if err != nil {
				writeRunnerError(w, err)
				return
			}
			if receipt.Status != "accepted" {
				var summary string
				if args.HistoryPolicy == "recent_summary" {
					summary, err = recentSubagentSummary(q.workspace, parent.ID)
					if err != nil {
						writeRunnerError(w, err)
						return
					}
				}
				if err = q.enqueueSubagent(ctx, child.ID, requestID, args.Task, summary); err != nil {
					var conflict *chatqueue.Conflict
					if !errors.As(err, &conflict) {
						writeRunnerError(w, err)
						return
					}
					// Python has already verified the immutable create intent.
					// Keep the first committed snapshot if parallel retries
					// captured different recent-summary Context.
					receipt, err = q.store.Prepared(ctx, child.ID, requestID)
					if err != nil || receipt.Status != "accepted" {
						writeRunnerError(w, conflict)
						return
					}
				}
			}
			_ = q.notify(ctx, child.ID)
			writeHistoryJSON(w, http.StatusOK, map[string]any{
				"session_id": child.ID, "name": child.Name, "workspace_path": child.Workspace, "branch": child.Branch,
				"state": "accepted", "execution_request_id": requestID, "created": child.Created,
			})
			return
		}
		children, err := reader.Subagents(ctx, parent.ID, request.UserID)
		if err != nil {
			writeRunnerError(w, err)
			return
		}
		children = slices.DeleteFunc(children, sessions.IsReplayChild)
		if operation == "roster" {
			atom, err := q.subagentRoster(ctx, children)
			if err != nil {
				writeRunnerError(w, err)
				return
			}
			writeHistoryJSON(w, http.StatusOK, atom)
			return
		}
		if operation == "wait" {
			args := struct {
				Targets        []subagentTarget `json:"targets"`
				TimeoutSeconds float64          `json:"timeout_seconds"`
			}{TimeoutSeconds: 10}
			if json.Unmarshal(request.Arguments, &args) != nil {
				http.Error(w, "无效的等待参数", http.StatusBadRequest)
				return
			}
			result, err := q.waitSubagents(ctx, args.Targets, children, args.TimeoutSeconds, background, parent.ID, request.UserID)
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			writeHistoryJSON(w, http.StatusOK, result)
			return
		}
		var args struct {
			subagentTarget
			Message string `json:"message"`
		}
		if json.Unmarshal(request.Arguments, &args) != nil {
			http.Error(w, "无效的子智能体参数", http.StatusBadRequest)
			return
		}
		child, err := resolveSubagent(children, args.subagentTarget)
		if err != nil {
			http.Error(w, err.Error(), http.StatusNotFound)
			return
		}
		result := map[string]any{"session_id": child.ID, "name": child.SubagentName}
		switch operation {
		case "send_message":
			initial, err := q.store.Prepared(ctx, child.ID, "spawn-init:"+child.ID)
			if err != nil {
				writeRunnerError(w, err)
				return
			}
			if initial.Status != "accepted" {
				http.Error(w, "子智能体尚未完成创建，请用原 request_id 重试 spawn_agent", http.StatusConflict)
				return
			}
			if !textWithin(args.RequestID, 1, 128) || strings.TrimSpace(args.RequestID) == "" || strings.HasPrefix(args.RequestID, "spawn-init:") ||
				!textWithin(args.Message, 1, 65536) || strings.TrimSpace(args.Message) == "" {
				http.Error(w, "需要有效的 message 和 request_id", http.StatusBadRequest)
				return
			}
			if err := q.enqueueSubagent(ctx, child.ID, args.RequestID, args.Message, ""); err != nil {
				var conflict *chatqueue.Conflict
				if errors.As(err, &conflict) {
					http.Error(w, conflict.Message, http.StatusConflict)
				} else {
					writeRunnerError(w, err)
				}
				return
			}
			result["state"], result["queued_request_id"] = "accepted", args.RequestID
		case "interrupt_agent":
			if err := runtime.interruptSubagent(ctx, child.ID); err != nil {
				writeRunnerError(w, err)
				return
			}
			result["acknowledged"] = true
		default:
			http.NotFound(w, r)
			return
		}
		writeHistoryJSON(w, http.StatusOK, result)
	})
}

func (q queueBusiness) enqueueSubagent(ctx context.Context, sid, requestID, text, summary string) error {
	values := map[string]any{}
	if summary != "" {
		values["context_attachments"] = []map[string]string{{
			"id": "parent-summary", "label": "父会话近期摘要", "content": summary,
		}}
	}
	options, _ := json.Marshal(values)
	if err := q.store.EnqueueChildInput(ctx, sid, requestID, text, options); err != nil {
		return err
	}
	_ = q.notify(ctx, sid)
	return nil
}

func (c *chatRuntime) interruptSubagent(ctx context.Context, sid string) error {
	snapshot, err := c.business.store.Snapshot(ctx, sid)
	if err != nil {
		return err
	}
	for _, item := range snapshot.Items {
		if item.Status == chatqueue.Pending {
			if _, err := c.business.settleUnstartedSubagent(ctx, item, "cancelled"); err != nil {
				return err
			}
		}
	}
	if err = c.business.cancelUnstarted(ctx, sid); err != nil {
		return err
	}
	_, err = c.stop(ctx, sid, "")
	return err
}

func recentSubagentSummary(workspace, sid string) (string, error) {
	history, err := sessions.ReadRootMetadataAt(workspace, sid)
	if err != nil {
		return "", err
	}
	var lines []string
	entries := history.ActiveBranchEntries()
	for i := len(entries) - 1; i >= 0 && len(lines) < 3; i-- {
		var message struct {
			Role    string `json:"role"`
			Content string `json:"content"`
		}
		entry := entries[i]
		if entry.Kind != "message" || json.Unmarshal(entry.Message, &message) != nil || message.Role != "assistant" {
			continue
		}
		// Only prose from assistant replies is eligible. Omit code, URLs,
		// credential-related lines and pasted token-like values.
		text := strings.FieldsFunc(message.Content, func(r rune) bool { return r == '\n' || r == '。' })
		for _, line := range text {
			if safeSubagentSummaryLine(line) {
				lines = append(lines, boundedSubagentText(line))
				break
			}
		}
	}
	return strings.Join(lines, "\n"), nil
}

func safeSubagentSummaryLine(line string) bool {
	line = strings.ToLower(strings.TrimSpace(line))
	if line == "" {
		return false
	}
	for _, marker := range []string{"`", "://", "bearer", "password", "token", "secret", "api key", "api_key", "credential", "密码", "密钥", "令牌", "凭据"} {
		if strings.Contains(line, marker) {
			return false
		}
	}
	for _, word := range strings.FieldsFunc(line, func(r rune) bool { return unicode.IsSpace(r) || r > unicode.MaxASCII }) {
		if len(word) >= 24 {
			return false
		}
	}
	return true
}

func (q queueBusiness) subagentRoster(ctx context.Context, children []sessions.Session) (serverapi.Atom, error) {
	const source = "subagents:roster"
	atom := serverapi.Atom{Name: source, Order: 58, Status: "absent", UpdateFormat: "diff", InjectionPolicy: "refresh"}
	var lines []string
	for _, child := range children {
		label := fmt.Sprintf("%s (%s)", *child.SubagentName, child.ID)
		ref, err := q.bindSubagentWait(ctx, child, subagentTarget{})
		if err != nil {
			lines = append(lines, label+" · 已结束 · 未提交任务")
			continue
		}
		result, err := q.subagentResult(ctx, ref)
		if err != nil {
			return atom, err
		}
		if result.State == "running" {
			lines = append(lines, label+" · 运行中")
		} else {
			lines = append(lines, label+" · 已结束 · "+result.EndReason+" "+result.Summary)
		}
	}
	if len(lines) != 0 {
		atom.Status = "present"
		atom.Value = &serverapi.ContextValue{
			Content: strings.Join(lines, "\n"),
			Source:  map[string]any{"kind": "runtime-context", "key": source, "form": "diff"},
			Display: map[string]any{"title": "子智能体"},
		}
	}
	return atom, nil
}
