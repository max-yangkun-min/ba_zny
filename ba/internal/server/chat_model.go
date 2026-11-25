package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
)

func (c *chatRuntime) selectModel(ctx context.Context, id socketiogateway.Identity, args []any) (any, error) {
	return socketiogateway.PendingBusiness{Wait: func() (any, error) {
		return c.selectModelNow(ctx, id, args)
	}}, nil
}

func (c *chatRuntime) selectModelNow(ctx context.Context, id socketiogateway.Identity, args []any) (any, error) {
	if len(args) != 1 {
		return map[string]any{"status": "error", "message": "请选择可用模型"}, nil
	}
	raw, err := json.Marshal(args[0])
	if err != nil {
		return nil, err
	}
	var request struct {
		SessionID string `json:"session_id"`
		Model     string `json:"model"`
	}
	if json.Unmarshal(raw, &request) != nil || request.SessionID == "" || strings.TrimSpace(request.Model) == "" {
		return map[string]any{"status": "error", "message": "请选择可用模型"}, nil
	}
	level, err := c.business.writeAccess(ctx, id.UserID, request.SessionID)
	if err != nil {
		return nil, err
	}
	if level != "owner" {
		return map[string]any{"status": "error", "message": "Access denied"}, nil
	}
	if c.business.license != nil {
		if err := c.business.license(ctx, id); err != nil {
			return nil, err
		}
	}
	var selected struct {
		Model string `json:"model"`
	}
	if err := c.selectModelInput(ctx, map[string]any{"session_id": request.SessionID, "user_id": id.UserID, "model": request.Model}, &selected); err != nil {
		return nil, err
	}
	var broadcastErr error
	if c.business.broadcast != nil {
		broadcastErr = c.business.broadcast(ctx, "session:updated", request.SessionID, map[string]any{"session_id": request.SessionID, "model": selected.Model})
		if broadcastErr != nil {
			log.Printf("selected model broadcast failed: session=%s error=%v", request.SessionID, broadcastErr)
		}
	}
	// A failed model call is terminal, but its conversation and pending children
	// remain usable. Use a new run identity; never reopen a committed terminal.
	if err := c.resumeModelFailure(ctx, request.SessionID, id.UserID, selected.Model); err != nil {
		log.Printf("selected model resume failed: session=%s error=%v", request.SessionID, err)
		return map[string]any{"status": "error", "model": selected.Model, "message": "模型已切换，但未能确认之前的任务已接续，请查看对话状态。"}, nil
	}
	if broadcastErr != nil {
		return map[string]any{"status": "error", "model": selected.Model, "message": "模型已切换，但未能通知当前页面，请刷新确认。"}, nil
	}
	return map[string]any{"status": "ok", "model": selected.Model}, nil
}

func (c *chatRuntime) resumeModelFailure(ctx context.Context, sid, uid, model string) error {
	history, err := c.history(ctx, sid)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	latest := sessions.ActiveBusinessRun(history)
	if latest == nil || latest.Kind != "run_end" || sessions.BusinessRunStatus(*latest) != "failed" {
		return nil
	}
	var reason string
	_ = json.Unmarshal(latest.Extra["finish_reason"], &reason)
	if reason != "model_error" && reason != "context_length_exceeded" {
		return nil
	}
	rid, err := chatRunID()
	if err != nil {
		return err
	}
	seq := sessions.AdmissionLogSeq(history)
	input := &runner.ChatInput{}
	var runtimeEnv, oldID string
	_ = json.Unmarshal(latest.Extra["run_id"], &oldID)
	for _, entry := range history.Entries {
		var id string
		_ = json.Unmarshal(entry.Extra["run_id"], &id)
		if entry.Kind != "run_start" || id != oldID {
			continue
		}
		var previous runner.RunRequest
		if json.Unmarshal(entry.Extra["recovery_request"], &previous) != nil {
			continue
		}
		if previous.SessionID != sid || previous.UserID != uid || previous.RunID != oldID {
			return errors.New("恢复请求不属于当前会话和账号")
		}
		if previous.Input != nil {
			// Build a continuation with the original task settings. Input messages
			// and admission controls have already been committed and must not repeat.
			encoded, encodeErr := json.Marshal(previous.Input)
			if encodeErr != nil {
				return encodeErr
			}
			var fields map[string]json.RawMessage
			if err := json.Unmarshal(encoded, &fields); err != nil {
				return err
			}
			for _, key := range []string{"message", "display_message", "client_request_id", "command_id", "mode_override", "whatif", "branch_tip", "start_reason"} {
				delete(fields, key)
			}
			encoded, err = json.Marshal(fields)
			if err != nil {
				return err
			}
			if err = json.Unmarshal(encoded, input); err != nil {
				return err
			}
		}
		if previous.RuntimeEnv != "" {
			secrets, decryptErr := serviceauth.DecryptRuntimeSecrets(c.key, sid, oldID, previous.RuntimeEnv)
			if decryptErr != nil {
				return decryptErr
			}
			runtimeEnv, err = serviceauth.EncryptRuntimeSecrets(c.key, sid, rid, secrets)
			if err != nil {
				return err
			}
		}
	}
	if err := touchSession(ctx, c.business.store.DB, c.business.store.Postgres, sid); err != nil {
		return err
	}
	input.ModelOverride, input.StartReason = model, "model-recovery"
	_, err = c.queue.SubmitRun(ctx, runner.RunRequest{SessionID: sid, UserID: uid, RunID: rid, Kind: "start", ExpectedAdmissionLogSeq: &seq,
		Input: input, RuntimeEnv: runtimeEnv, ModelRecoveryFrom: oldID})
	return err
}

func registerRunnerModelChoice(mux *http.ServeMux, db *sql.DB, postgres bool) {
	mux.HandleFunc("POST /api/internal/runner/model-choice", func(w http.ResponseWriter, r *http.Request) {
		var lookup struct {
			SessionID string `json:"session_id"`
			UserID    string `json:"user_id"`
		}
		if !decodeRunnerRequest(w, r, &lookup) {
			return
		}
		var model sql.NullString
		err := db.QueryRowContext(r.Context(), "SELECT model FROM sessions WHERE id="+sqlBind(postgres, 1)+" AND user_id="+sqlBind(postgres, 2), lookup.SessionID, lookup.UserID).Scan(&model)
		if err != nil {
			if !errors.Is(err, sql.ErrNoRows) {
				http.Error(w, "暂时无法读取模型选择", http.StatusServiceUnavailable)
				return
			}
			http.Error(w, "找不到会话", http.StatusNotFound)
			return
		}
		writeHistoryJSON(w, http.StatusOK, map[string]any{"model": model.String})
	})
}
