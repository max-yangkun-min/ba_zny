package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/actiongate"
	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
)

const actionBindingsPath = "/api/action-origins/bind"

type authenticatedOwnerCredentialKey struct{}

type actionOriginHandler struct {
	store    *actiongate.Store
	identity consoleIdentity
	key      []byte
}

// Only authenticated host/owner credentials can attest owner input.
// Raw PATs were historically exposed in sandboxes and have no such authority.
func backendCredential(r *http.Request, key []byte) bool {
	if verified, _ := r.Context().Value(authenticatedOwnerCredentialKey{}).(bool); verified {
		return true
	}
	credential := auth.SelectCredential(r, "", false)
	return backendToken(key, credential.Token)
}
func backendToken(key []byte, token string) bool {
	scoped, err := serviceauth.OpenCredential(key, token, time.Now())
	return err == nil && scoped.CanDecide()
}
func (h *actionOriginHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	auth.ApplyCORS(w, r)
	w.Header().Set("Cache-Control", "no-store")
	owner, _, err := h.identity(r.Context(), r)
	if err != nil {
		auth.WriteAuthFailure(w, err)
		return
	}
	if !backendCredential(r, h.key) {
		writeJSONError(w, 403, "请由个人助手本人登录后提交；沙盒凭证不能登记本人来源")
		return
	}

	var input struct {
		SessionID string   `json:"session_id"`
		RequestID string   `json:"request_id"`
		OriginIDs []string `json:"origin_ids"`
		Origins   []struct {
			actiongate.Origin
			Places json.RawMessage `json:"places"`
		} `json:"origins"`
	}
	if r.Method == http.MethodGet {
		input.SessionID = r.URL.Query().Get("session_id")
	} else if decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 512<<10)); decodeOriginBinding(decoder, &input) != nil {
		writeJSONError(w, 422, "来源关联无效")
		return
	}
	// No parent/admin session access: approval provenance is owner-only.
	var actual string
	err = h.store.DB.QueryRowContext(r.Context(), "SELECT user_id FROM sessions WHERE id="+sqlBind(h.store.Postgres, 1), input.SessionID).Scan(&actual)
	if err != nil || actual != owner {
		writeJSONError(w, 403, "只能关联本人的会话")
		return
	}
	if r.Method == http.MethodGet {
		origins, e := h.store.ExecutionOrigins(r.Context(), owner, input.SessionID, r.URL.Query().Get("execution_id"))
		if e != nil {
			writeJSONError(w, 500, "执行来源不可用")
			return
		}
		writeJSON(w, 200, origins)
		return
	}
	origins := make([]actiongate.Origin, 0, len(input.Origins))
	for _, item := range input.Origins {
		origins = append(origins, item.Origin)
	}
	err = h.store.Bind(r.Context(), owner, input.SessionID, input.RequestID, input.OriginIDs, origins...)
	if err != nil {
		writeJSONError(w, 409, "来源资料不可用或已固定")
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func decodeOriginBinding(decoder *json.Decoder, input any) error {
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(input); err != nil {
		return err
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return errors.New("trailing input")
	}
	return nil
}

func confirmPreparedOrigin(actions *actiongate.Store) func(context.Context, chatqueue.PreparedWriter, string, string, string) error {
	return func(ctx context.Context, w chatqueue.PreparedWriter, sid, request, item string) error {
		owner, _ := ctx.Value(trustedPreparedProducerKey{}).(string)
		if owner == "" {
			return nil
		}
		if interactive, _ := ctx.Value(interactivePreparedProducerKey{}).(bool); interactive {
			return actions.ConfirmOwnerPrepared(ctx, w, owner, sid, request, item)
		}
		return actions.ConfirmPrepared(ctx, w, owner, sid, request, item)
	}
}
