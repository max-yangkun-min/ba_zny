// Package feishu binds the built-in connector to the user's SuperWork account.
// Third-party credentials and authorization are owned exclusively by SuperWork.
package feishu

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"net/http"
	"net/url"
	"slices"
	"strings"
)

const Name = "connector.builtin.feishu"

var ErrRequired = errors.New("请先完成飞书连接并在 BA 启用")

type Broker struct {
	Store     *pluginconfig.Store
	SuperWork *SuperWorkClient
}

// State contains BA's binding, never a Feishu app secret or platform token.
type State struct {
	ConnectionID          string            `json:"connection_id"`
	AppID                 string            `json:"app_id,omitempty"`
	AccountLabel          string            `json:"account_label,omitempty"`
	PAT                   string            `json:"pat"`
	Enabled               bool              `json:"enabled"`
	ActivationPending     bool              `json:"activation_pending"`
	Capabilities          []string          `json:"capabilities"`
	OperationCapabilities map[string]string `json:"operation_capabilities"`
	CatalogRevision       string            `json:"catalog_revision,omitempty"`
}

// localView annotates SW's public outcome with BA-owned activation intent.
func (s *State) localView(result map[string]any) View {
	result["enabled"] = s.Enabled
	result["activation_pending"] = s.ActivationPending
	return View(result)
}

type View map[string]any
type Action struct {
	Action               string   `json:"action"`
	PushURL              string   `json:"push_url,omitempty"`
	Capabilities         []string `json:"capabilities,omitempty"`
	AttemptID            string   `json:"attempt_id,omitempty"`
	Enable               *bool    `json:"enable,omitempty"`
	ExpectedConnectionID string   `json:"expected_connection_id,omitempty"`
}

func (b *Broker) read(ctx context.Context, id pluginconfig.Identity) (*pluginconfig.Connection, *State, error) {
	c, e := b.Store.ReadConnection(ctx, id, Name)
	if e != nil {
		return nil, nil, e
	}
	raw, _ := json.Marshal(c.State)
	s := &State{}
	if e = json.Unmarshal(raw, s); e != nil {
		return nil, nil, e
	}
	return c, s, nil
}
func (b *Broker) save(ctx context.Context, id pluginconfig.Identity, c *pluginconfig.Connection, s *State, label string) error {
	raw, _ := json.Marshal(s)
	var state map[string]any
	_ = json.Unmarshal(raw, &state)
	if !s.Enabled {
		c.Status = "disconnected"
	}
	return b.Store.SaveConnection(ctx, id, Name, c, state, label, s.Enabled)
}
func credential(current, presented string) (string, error) {
	token := current
	if presented != "" {
		token = presented
	}
	if !strings.HasPrefix(token, "sk-blade-v3-") || strings.HasPrefix(token, "sk-blade-v3-web-") || strings.ContainsAny(token, "\r\n") {
		return "", errors.New("请使用当前用户的 Blade PAT 连接 SW")
	}
	return token, nil
}
func (b *Broker) View(ctx context.Context, id pluginconfig.Identity, presented string) (View, error) {
	c, s, e := b.read(ctx, id)
	if e != nil {
		return nil, e
	}
	token, e := credential(s.PAT, presented)
	if e != nil {
		return nil, e
	}
	if s.ConnectionID == "" {
		return b.disconnectedView(ctx, token), nil
	}
	_, result, e := b.SuperWork.request(ctx, "GET", "/v1/connections/"+url.PathEscape(s.ConnectionID), token, nil)
	if e != nil {
		var remote *RemoteError
		if errors.As(e, &remote) && remote.Status == http.StatusNotFound {
			if saveErr := b.clearBinding(ctx, id, c, token); saveErr != nil {
				return nil, saveErr
			}
			view := b.disconnectedView(ctx, token)
			view["error"] = map[string]any{"code": "CONNECTION_NOT_FOUND", "message": "SuperWork 中的飞书连接已断开，请重新连接应用。", "retryable": false, "trace_id": remote.TraceID}
			return view, nil
		}
		return nil, e
	}
	bindingChanged := s.updatePublicBinding(result)
	catalogChanged := s.updateCatalog(result)
	if token != s.PAT || bindingChanged || catalogChanged {
		s.PAT = token
		if e := b.save(ctx, id, c, s, s.AccountLabel); e != nil {
			return nil, e
		}
	}
	return s.localView(result), nil
}

// SW outcomes and local enablement have separate ownership. CAS prevents a late
// authorization response from re-enabling a binding disabled during the request.
func (b *Broker) Authorize(ctx context.Context, id pluginconfig.Identity, digest, presented string, a Action) (View, error) {
	c, s, e := b.read(ctx, id)
	if e != nil {
		return nil, e
	}
	token, e := credential(s.PAT, presented)
	if e != nil {
		return nil, e
	}
	if a.Action != "remove" && a.ExpectedConnectionID != "" && a.ExpectedConnectionID != s.ConnectionID {
		return nil, errors.New("飞书连接已更换，请重新发起原任务")
	}
	if a.Action == "remove" {
		return b.remove(ctx, id, c, s, token, a.ExpectedConnectionID)
	}
	if c.Digest == "" || (s.ConnectionID == "" && c.Digest != digest) {
		c, e = b.Store.BeginConnection(ctx, id, Name, digest, 0)
		if e != nil {
			return nil, e
		}
	}
	if s.ConnectionID == "" {
		if a.Action != "app" && a.Action != "plan" && a.Action != "authorize" {
			return nil, ErrRequired
		}
		_, created, e := b.SuperWork.request(ctx, "POST", "/v1/connections", token, map[string]any{"provider": "feishu"})
		if e != nil {
			return nil, e
		}
		s.ConnectionID, _ = created["connection_id"].(string)
		if s.ConnectionID == "" {
			return nil, errors.New("SW 未返回飞书连接标识")
		}
		s.ActivationPending = true
		s.updatePublicBinding(created)
	}
	s.PAT = token
	path := "/v1/connections/" + url.PathEscape(s.ConnectionID)
	body := map[string]any{"action": a.Action}
	if a.Capabilities != nil {
		body["capabilities"] = a.Capabilities
	}
	if a.AttemptID != "" {
		body["attempt_id"] = a.AttemptID
	}
	switch a.Action {
	case "plan":
		path += "/authorization-plans"
		body = map[string]any{"capabilities": a.Capabilities}
	case "app", "user", "poll", "finish", "cancel", "authorize", "permissions":
		path += "/authorization-attempts"
	case "check":
		path += "/checks"
		body = map[string]any{}
	case "pause", "resume":
		path = "/v1/subscriptions/" + url.PathEscape(s.ConnectionID)
		body = map[string]any{"enabled": a.Action == "resume"}
	case "bind":
		path = "/v1/subscriptions"
		body = map[string]any{"connection_id": s.ConnectionID, "push_url": a.PushURL}
	default:
		return nil, errors.New("授权步骤无效")
	}
	method := "POST"
	if a.Action == "pause" || a.Action == "resume" {
		method = "PATCH"
	}
	_, result, e := b.SuperWork.request(ctx, method, path, token, body)
	if e != nil {
		return nil, e
	}
	if a.Action == "finish" && result["error"] != nil {
		// SW may keep a ready connection while reporting a failed authorization
		// step. Its remote changes are not rolled back, but that result must not
		// commit BA execution authority. Read current enablement in case the user
		// disabled this binding while the SW request was in flight.
		_, current, readErr := b.read(ctx, id)
		if readErr != nil {
			return nil, readErr
		}
		return current.localView(result), nil
	}
	s.updatePublicBinding(result)
	s.updateCatalog(result)
	if a.Action == "finish" {
		connected, _ := result["connected"].(bool)
		if !connected {
			_, current, readErr := b.read(ctx, id)
			if readErr != nil {
				return nil, readErr
			}
			return current.localView(result), errors.New("飞书尚无可启用的能力，请完成至少一项授权")
		}
		// Permission planning and SW authorization prepare a selection. Only
		// explicit BA enablement commits that selection as execution authority.
		if a.Capabilities != nil {
			s.Capabilities = append([]string{}, a.Capabilities...)
		} else if selected, ok := result["selected_capabilities"].([]any); ok {
			s.Capabilities = []string{}
			for _, item := range selected {
				if value, ok := item.(string); ok {
					s.Capabilities = append(s.Capabilities, value)
				}
			}
		}
		s.ActivationPending = false
		s.Enabled = true
		if a.Enable != nil {
			s.Enabled = *a.Enable
		}
	}
	if e = b.save(ctx, id, c, s, s.AccountLabel); e != nil {
		return nil, e
	}
	return s.localView(result), nil
}
func (b *Broker) Diagnostics(ctx context.Context, id pluginconfig.Identity, presented string) (map[string]any, error) {
	c, s, e := b.read(ctx, id)
	if e != nil {
		return nil, e
	}
	token, e := credential(s.PAT, presented)
	if e != nil {
		return nil, e
	}
	if s.ConnectionID == "" {
		return nil, ErrRequired
	}
	_, result, e := b.SuperWork.request(ctx, "GET", "/v1/connections/"+url.PathEscape(s.ConnectionID)+"/diagnostics", token, nil)
	if e == nil {
		if connection, ok := result["connection"].(map[string]any); ok {
			bindingChanged := s.updatePublicBinding(connection)
			if s.updateCatalog(connection) || bindingChanged {
				if err := b.save(ctx, id, c, s, s.AccountLabel); err != nil {
					return nil, err
				}
			}
			s.localView(connection)
		}
	}
	return result, e
}

// PublicBinding is a public identity snapshot, not execution authority. Empty
// AppID means an older binding has not yet been refreshed from a SW View.
type PublicBinding struct {
	ConnectionID string `json:"connection_id"`
	AppID        string `json:"app_id,omitempty"`
	AccountLabel string `json:"account_label,omitempty"`
}

func (b *Broker) PublicBinding(ctx context.Context, id pluginconfig.Identity) (*PublicBinding, error) {
	_, s, err := b.read(ctx, id)
	if err != nil {
		return nil, err
	}
	if s.ConnectionID == "" {
		return nil, ErrRequired
	}
	return &PublicBinding{ConnectionID: s.ConnectionID, AppID: s.AppID, AccountLabel: s.AccountLabel}, nil
}

// Cache only explicitly public fields from already obtained SW responses. Plans
// and partial responses may omit identity; omission must not erase a known app.
func (s *State) updatePublicBinding(view map[string]any) bool {
	beforeApp, beforeLabel := s.AppID, s.AccountLabel
	if app, ok := view["app_id"].(string); ok {
		if app != s.AppID {
			s.AccountLabel = ""
		}
		s.AppID = app
	}
	if label, ok := view["label"].(string); ok {
		s.AccountLabel = label
	}
	return beforeApp != s.AppID || beforeLabel != s.AccountLabel
}

// Routing is private host data. PATs never enter tool arguments or metadata.
func (b *Broker) Routing(ctx context.Context, id pluginconfig.Identity, catalog bool) (string, string, string, int64, error) {
	c, s, e := b.read(ctx, id)
	if e != nil {
		return "", "", "", 0, e
	}
	if s.ConnectionID == "" || (!catalog && (!s.Enabled || c.Status != "connected")) {
		return "", "", "", 0, ErrRequired
	}
	token, e := credential(s.PAT, "")
	if e != nil {
		return "", "", "", 0, e
	}
	endpoint, e := b.SuperWork.endpoint()
	if e != nil {
		return "", "", "", 0, e
	}
	return endpoint + "/mcp", token, s.ConnectionID, c.Revision, nil
}
func (b *Broker) CheckTool(ctx context.Context, id pluginconfig.Identity, tool string, args map[string]any) error {
	_, s, e := b.read(ctx, id)
	if e != nil {
		return e
	}
	if !s.Enabled {
		return ErrRequired
	}
	if tool == "message_send" || tool == "message_reply" {
		if identity, _ := args["identity"].(string); identity != "" && identity != "bot" {
			return errors.New("当前飞书连接仅允许机器人发送消息")
		}
	}
	if capability, known := s.OperationCapabilities[tool]; known && !legacyTool(tool) {
		if !slices.Contains(s.Capabilities, capability) {
			return b.operationRecovery(ctx, s, tool, capability)
		}
		return nil
	}
	if !legacyTool(tool) {
		return errors.New("此飞书操作尚未进入连接目录，请刷新连接状态后重试")
	}
	if tool == "messages_read_status" {
		return errors.New("当前连接不支持可靠查询本人已读状态，不需要扫码授权")
	}
	capability := map[string]string{"message_send": "bot_send", "message_reply": "bot_send", "contacts_search": "contacts_search", "messages_read_status": "read_status"}[tool]
	if tool == "messages_search" {
		if args["identity"] == "bot" {
			if !slices.Contains(s.Capabilities, "bot_receive_p2p") && !slices.Contains(s.Capabilities, "bot_receive_at") && !slices.Contains(s.Capabilities, "bot_receive_group") {
				return errors.New("机器人消息接收尚未在 BA 启用")
			}
		} else {
			capability = "user_search"
		}
	}
	if tool == "messages_get" || tool == "messages_list" {
		switch args["chat_type"] {
		case "p2p":
			capability = "user_read_p2p"
		case "group":
			capability = "user_read_group"
		default:
			return errors.New("请明确消息所属的私聊或群聊类型")
		}
	}
	if capability != "" && !slices.Contains(s.Capabilities, capability) {
		return b.operationRecovery(ctx, s, tool, capability)
	}
	return nil
}

// Disconnect disables only BA. The SW account and PA subscription survive.
func (b *Broker) Disconnect(ctx context.Context, id pluginconfig.Identity) error {
	c, s, e := b.read(ctx, id)
	if e != nil {
		return e
	}
	if c.Digest == "" {
		return nil
	}
	s.Enabled = false
	s.ActivationPending = false
	return b.save(ctx, id, c, s, "")
}
