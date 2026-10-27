package feishu

import (
	"context"
	"errors"
	"net/http"
	"net/url"

	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
)

// clearBinding also serves View's authoritative 404 path. A revision tombstone
// prevents an old response from overwriting a newly associated application.
func (b *Broker) clearBinding(ctx context.Context, id pluginconfig.Identity, current *pluginconfig.Connection, token string) error {
	cleared := *current
	cleared.AccountLabel, cleared.VerifiedAt = "", ""
	return b.save(ctx, id, &cleared, &State{PAT: token}, "")
}

func (b *Broker) disconnectedView(ctx context.Context, token string) View {
	view := View{"provider": "feishu", "phase": "disconnected", "connected": false, "enabled": false, "activation_pending": false, "user_authorized": false, "delivery_bound": false, "subscription_state": "not_bound", "capabilities": []any{}, "permissions": []any{}, "operations": []any{}, "domains": []any{}, "selected_capabilities": []any{}}
	_, catalog, err := b.SuperWork.request(ctx, "GET", "/v1/feishu/catalog", token, nil)
	if err != nil {
		view["catalog_unavailable"] = true
		return view
	}
	// Only the public directory belongs to a fresh connection. Never copy a
	// previous application's identity, grants, attempts or subscriptions.
	for _, key := range []string{"catalog_revision", "domains", "operations", "capabilities", "permissions", "selected_capabilities"} {
		if value, ok := catalog[key]; ok {
			view[key] = value
		}
	}
	return view
}

func (b *Broker) remove(ctx context.Context, id pluginconfig.Identity, current *pluginconfig.Connection, state *State, token, expected string) (View, error) {
	if state.ConnectionID == "" {
		return b.disconnectedView(ctx, token), nil // A confirmed removal is retryable.
	}
	if expected == "" {
		return nil, errors.New("请先刷新连接，并确认要移除的当前连接")
	}
	if expected != state.ConnectionID {
		return nil, pluginconfig.ErrConflict
	}
	_, result, err := b.SuperWork.request(ctx, "POST", "/v1/connections/"+url.PathEscape(state.ConnectionID)+"/disconnect", token, map[string]any{})
	var remote *RemoteError
	alreadyGone := errors.As(err, &remote) && remote.Status == http.StatusNotFound
	if err != nil && !alreadyGone {
		message := "移除尚未完成或结果待确认，请用原连接重试，或查看连接诊断"
		if remote != nil {
			return nil, &RemoteError{Status: remote.Status, Message: message, Code: remote.Code, TraceID: remote.TraceID}
		}
		return nil, errors.New(message)
	}
	if !alreadyGone && (result["disconnected"] != true || result["error"] != nil) {
		return nil, errors.New("SW 尚未确认移除，请用原连接重试，或查看连接诊断")
	}
	if err := b.clearBinding(ctx, id, current, token); err != nil {
		return nil, err
	}
	return b.disconnectedView(ctx, token), nil
}
