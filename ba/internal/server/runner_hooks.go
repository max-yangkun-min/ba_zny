package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"path/filepath"

	"github.com/blade-hq/blade-agent/ba/internal/host/hooksync"
	"github.com/blade-hq/blade-agent/ba/internal/host/hubclient"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/host/users"
	"github.com/blade-hq/blade-agent/ba/internal/pack"
	"github.com/blade-hq/blade-agent/ba/internal/userhome"
)

func registerRunnerHooks(mux *http.ServeMux, workspace string, reader *sessions.Reader, keys *users.Store, resolver *sessionVersionPathResolver, packs *pack.Store) {
	hub, configErr := hubclient.FromEnv()
	homes := userhome.Options{Workspace: workspace}
	if resolver != nil {
		homes = resolver.homeOptions()
	}
	home, homeErr := userhome.New(homes)
	sync := hooksync.Service{Workspace: workspace, Hub: hub}
	mux.HandleFunc("POST /api/internal/runner/hooks", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			SessionID string `json:"session_id"`
			UserID    string `json:"user_id"`
			Token     string `json:"registry_token"`
		}
		if !decodeRunnerRequest(w, r, &req) {
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), hooksync.Budget)
		defer cancel()
		session, err := reader.Get(ctx, req.SessionID)
		if err != nil {
			writeHookFailure(w, err)
			return
		}
		if session == nil || (session.UserID != nil && *session.UserID != req.UserID) || (session.UserID == nil && req.UserID != "") {
			writeHookFailure(w, hooksync.ErrSessionGone)
			return
		}
		if configErr != nil {
			writeHookFailure(w, configErr)
			return
		}
		owner := ""
		if session.UserID != nil {
			owner = *session.UserID
		}
		token := ""
		if hub != nil {
			token, err = keys.FirstActiveV3Plaintext(ctx, owner)
			if err != nil {
				writeHookFailure(w, err)
				return
			}
			if token == "" {
				token = req.Token
			}
		}
		dir := filepath.Join(workspace, "sessions", req.SessionID, ".runtime")
		if owner != "" {
			if homeErr != nil {
				writeHookFailure(w, homeErr)
				return
			}
			root, err := home.Home(ctx, owner)
			if err != nil {
				writeHookFailure(w, err)
				return
			}
			dir = filepath.Join(root, ".blade", "runtime", req.SessionID)
		}
		configs, err := sync.Configs(ctx, hooksync.Session{ID: req.SessionID, Owner: owner, Directory: dir, Check: func(ctx context.Context) error {
			live, err := reader.Get(ctx, req.SessionID)
			if err != nil {
				return err
			}
			if live == nil || (live.UserID == nil) != (session.UserID == nil) || (live.UserID != nil && *live.UserID != owner) {
				return hooksync.ErrSessionGone
			}
			return nil
		}}, token)
		if err != nil {
			writeHookFailure(w, err)
			return
		}
		if packs != nil && owner != "" {
			agent, err := packs.SessionAgent(ctx, owner, req.SessionID)
			if err != nil {
				writeHookFailure(w, err)
				return
			}
			for _, hook := range agent.Hooks {
				raw, err := json.Marshal(hook)
				if err != nil {
					writeHookFailure(w, err)
					return
				}
				configs = append(configs, raw)
			}
		}
		writeHistoryJSON(w, http.StatusOK, map[string]any{"configs": configs})
	})
}

func writeHookFailure(w http.ResponseWriter, err error) {
	var response *hubclient.HTTPError
	status, code, message := http.StatusServiceUnavailable, "hook_prepare_unavailable", "暂时无法准备会话钩子，请稍后重试。"
	switch {
	case errors.Is(err, hooksync.ErrSessionGone):
		status, code, message = http.StatusForbidden, "hook_session_unavailable", "会话已不可访问。"
	case errors.Is(err, hooksync.ErrInvalid):
		status, code, message = http.StatusUnprocessableEntity, "hook_configuration_invalid", "会话钩子校验失败，请检查钩子配置。"
	case errors.As(err, &response) && (response.Status == http.StatusUnauthorized || response.Status == http.StatusForbidden):
		status, code, message = response.Status, "hook_hub_unauthorized", "无法验证 Blade Hub 钩子权限，请检查授权。"
	}
	writeHistoryJSON(w, status, map[string]any{"detail": map[string]string{"code": code, "source": "account-hooks", "user_message": message}})
}
