package server

import (
	"context"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/actiongate"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
)

const approvalsPath = "/api/action-approvals"
const approvalPath = approvalsPath + "/{approval_id}"

type actionApprovalHandler struct {
	store    *actiongate.Store
	identity consoleIdentity
	key      []byte
}

func (h *actionApprovalHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == approvalCancelPath {
		h.cancelExecution(w, r)
		return
	}
	auth.ApplyCORS(w, r)
	w.Header().Set("Cache-Control", "no-store")
	owner, _, err := h.identity(r.Context(), r)
	if err != nil {
		auth.WriteAuthFailure(w, err)
		return
	}
	id := r.PathValue("approval_id")
	if r.Method == http.MethodGet {
		if id == "" {
			rows, e := h.store.List(r.Context(), owner, r.URL.Query().Get("session_id"))
			if e != nil {
				writeJSONError(w, 500, "无法读取确认记录")
				return
			}
			for i := range rows {
				rows[i] = rows[i].Public()
			}
			writeJSON(w, 200, rows)
			return
		}
		a, e := h.store.Get(r.Context(), owner, id)
		if e != nil {
			writeJSONError(w, 404, "确认记录不存在")
			return
		}
		writeJSON(w, 200, a.Public())
		return
	}
	if !backendCredential(r, h.key) {
		writeJSONError(w, 403, "只能由所有者本人登录后决定；沙盒凭证不能批准")
		return
	}
	var input actiongate.Decision
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || decoder.Decode(new(any)) != io.EOF {
		writeJSONError(w, 422, "确认参数无效")
		return
	}
	a, e := h.store.Decide(r.Context(), owner, owner, id, input, time.Now())
	if e != nil {
		writeJSONError(w, 409, "确认内容或状态已变化，请刷新卡片")
		return
	}
	writeJSON(w, 200, a.Public())
}

func runActionApprovals(ctx context.Context, store *actiongate.Store, dispatcher *sessionmcp.Dispatcher) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			actions, err := store.Work(ctx, "connector")
			if err != nil {
				log.Printf("approval work unavailable: %v", err)
				continue
			}
			for _, a := range actions {
				if a.State == "pending" {
					if a.ExpiresAt <= time.Now().UnixMilli() {
						_, _ = store.Decide(ctx, a.Owner, a.Owner, a.ID, actiongate.Decision{Revision: a.Revision, Digest: a.Digest, Request: "expiry:" + a.ID}, time.Now())
					}
					continue
				}
				if a.State == "executing" {
					// Never retry an abandoned remote call. No network is performed while locked.
					if time.Now().UnixMilli()-a.UpdatedAt > int64((10*time.Minute)/time.Millisecond) {
						_ = store.Finish(ctx, a, "uncertain", nil, "执行回执中断，结果尚未确认；不会自动重发")
					}
					continue
				}
				if a.Call.Adapter != "connector" {
					continue
				}
				claimed, e := store.Claim(ctx, a.Owner, a.ID, "connector", time.Now())
				if e != nil || claimed == nil {
					continue
				}
				executeApprovedConnector(ctx, store, dispatcher, *claimed)
			}
		}
	}
}
func executeApprovedConnector(ctx context.Context, store *actiongate.Store, dispatcher *sessionmcp.Dispatcher, a actiongate.Approval) {
	callCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	callCtx = sessionmcp.WithInvocation(callCtx, sessionmcp.Invocation{ExecutionID: a.Call.Execution, RequestID: a.Call.Request, ToolCallID: a.Call.ToolCall, InnerCallID: a.Call.InnerCall})
	callCtx = sessionmcp.WithApprovedAction(callCtx, a)
	result, err := dispatcher.AdmitAndDispatch(callCtx, sessionmcp.Identity{UserID: a.Owner, SessionID: a.Call.Session}, a.Call.Source, a.Call.Tool, a.Call.Arguments, sessionmcp.AgentPurpose)
	state := "succeeded"
	message := ""
	var payload []byte
	if err != nil {
		current, e := store.Get(ctx, a.Owner, a.ID)
		state = "failed"
		if e != nil || current.RemoteStarted {
			state = "uncertain"
		}
		message = "确认动作未取得成功回执，请查看记录后决定是否重新申请"
	} else {
		normalized := sessionmcp.NormalizeResult(result)
		payload, _ = json.Marshal(normalized)
		if normalized.IsError {
			state = "failed"
		}
	}
	if e := store.Finish(ctx, a, state, payload, message); e != nil {
		log.Printf("approval finish %s: %v", a.ID, e)
	}
}
