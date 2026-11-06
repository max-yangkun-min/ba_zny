// Package managedconnectors binds built-in connectors to the user's SuperWork account.
// Third-party credentials and authorization are owned exclusively by SuperWork.
package managedconnectors

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"net/http"
	"net/url"

	"strings"
)

const Name = "connector.builtin.feishu"

var ErrRequired = errors.New("请先完成连接并在 BA 启用")

type Broker struct {
	ConnectorName string
	Store         *pluginconfig.Store
	SuperWork     *SuperWorkClient
	Feishu        FeishuPolicy
}

// State contains BA's binding, never a Feishu app secret or platform token.
type OperationRoute struct {
	ID           string `json:"id"`
	ToolName     string `json:"tool_name"`
	CapabilityID string `json:"capability_id"`
	Category     string `json:"category"`
	CategoryName string `json:"category_name,omitempty"`
	Effect       string `json:"effect"`
	Name         string `json:"name,omitempty"`
}

type State struct {
	OperationRoutes       []OperationRoute  `json:"operation_routes,omitempty"`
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
func (s *State) LocalView(result map[string]any) View {
	result["enabled"] = s.Enabled
	result["activation_pending"] = s.ActivationPending
	return View(result)
}

type View map[string]any
type Action struct {
	Email                string   `json:"email,omitempty"`
	AuthorizationCode    string   `json:"authorization_code,omitempty"`
	Action               string   `json:"action"`
	PushURL              string   `json:"push_url,omitempty"`
	Capabilities         []string `json:"capabilities,omitempty"`
	AttemptID            string   `json:"attempt_id,omitempty"`
	Enable               *bool    `json:"enable,omitempty"`
	ExpectedConnectionID string   `json:"expected_connection_id,omitempty"`
}

func (b *Broker) Read(ctx context.Context, id pluginconfig.Identity) (*pluginconfig.Connection, *State, error) {
	c, e := b.Store.ReadConnection(ctx, id, b.name())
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
func (b *Broker) Save(ctx context.Context, id pluginconfig.Identity, c *pluginconfig.Connection, s *State, label string) error {
	raw, _ := json.Marshal(s)
	var state map[string]any
	_ = json.Unmarshal(raw, &state)
	if !s.Enabled {
		c.Status = "disconnected"
	}
	return b.Store.SaveConnection(ctx, id, b.name(), c, state, label, s.Enabled)
}
func Credential(current, presented string) (string, error) {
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
	c, s, e := b.Read(ctx, id)
	if e != nil {
		return nil, e
	}
	token, e := Credential(s.PAT, presented)
	if e != nil {
		return nil, e
	}
	if s.ConnectionID == "" {
		return b.disconnectedView(ctx, token), nil
	}
	_, result, e := b.SuperWork.Request(ctx, "GET", "/v1/connections/"+url.PathEscape(s.ConnectionID), token, nil)
	if e != nil {
		var remote *RemoteError
		if errors.As(e, &remote) && remote.Status == http.StatusNotFound {
			if saveErr := b.clearBinding(ctx, id, c, token); saveErr != nil {
				return nil, saveErr
			}
			view := b.disconnectedView(ctx, token)
			view["error"] = map[string]any{"code": "CONNECTION_NOT_FOUND", "message": "SuperWork 中的连接已断开，请重新连接。", "retryable": false, "trace_id": remote.TraceID}
			return view, nil
		}
		return nil, e
	}
	bindingChanged := s.UpdatePublicBinding(result)
	catalogChanged := b.updateCatalog(s, result)
	if token != s.PAT || bindingChanged || catalogChanged {
		s.PAT = token
		if e := b.Save(ctx, id, c, s, s.AccountLabel); e != nil {
			return nil, e
		}
	}
	return s.LocalView(result), nil
}

// SW outcomes and local enablement have separate ownership. CAS prevents a late
// authorization response from re-enabling a binding disabled during the request.
func (b *Broker) Authorize(ctx context.Context, id pluginconfig.Identity, digest, presented string, a Action) (View, error) {
	if b.Policy().Provider == "feishu" && b.Feishu != nil {
		return b.Feishu.Authorize(ctx, id, digest, presented, a)
	}
	return b.authorizeManaged(ctx, id, digest, presented, a)
}
func (b *Broker) Diagnostics(ctx context.Context, id pluginconfig.Identity, presented string) (map[string]any, error) {
	c, s, e := b.Read(ctx, id)
	if e != nil {
		return nil, e
	}
	token, e := Credential(s.PAT, presented)
	if e != nil {
		return nil, e
	}
	if s.ConnectionID == "" {
		return nil, ErrRequired
	}
	_, result, e := b.SuperWork.Request(ctx, "GET", "/v1/connections/"+url.PathEscape(s.ConnectionID)+"/diagnostics", token, nil)
	if e == nil {
		if connection, ok := result["connection"].(map[string]any); ok {
			bindingChanged := s.UpdatePublicBinding(connection)
			if b.updateCatalog(s, connection) || bindingChanged {
				if err := b.Save(ctx, id, c, s, s.AccountLabel); err != nil {
					return nil, err
				}
			}
			s.LocalView(connection)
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
	_, s, err := b.Read(ctx, id)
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
func (s *State) UpdatePublicBinding(view map[string]any) bool {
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
	c, s, e := b.Read(ctx, id)
	if e != nil {
		return "", "", "", 0, e
	}
	if s.ConnectionID == "" || (!catalog && (!s.Enabled || c.Status != "connected")) {
		return "", "", "", 0, ErrRequired
	}
	token, e := Credential(s.PAT, "")
	if e != nil {
		return "", "", "", 0, e
	}
	endpoint, e := b.SuperWork.endpoint()
	if e != nil {
		return "", "", "", 0, e
	}
	return endpoint + b.Policy().MCPPath, token, s.ConnectionID, c.Revision, nil
}
func (b *Broker) CheckTool(ctx context.Context, id pluginconfig.Identity, tool string, args map[string]any) error {
	if b.Policy().Provider == "feishu" && b.Feishu != nil {
		return b.Feishu.CheckTool(ctx, id, tool, args)
	}
	_, s, err := b.Read(ctx, id)
	if err != nil {
		return err
	}
	if !s.Enabled {
		return ErrRequired
	}
	return nil
}
func (b *Broker) Tools(ctx context.Context, id pluginconfig.Identity) ([]string, error) {
	if b.Policy().Provider == "feishu" && b.Feishu != nil {
		return b.Feishu.Tools(ctx, id)
	}
	return nil, nil
}
func (b *Broker) updateCatalog(s *State, view map[string]any) bool {
	if b.Policy().Provider == "feishu" && b.Feishu != nil {
		return b.Feishu.UpdateCatalog(s, view)
	}
	return false
}

// Disconnect disables only BA. The SW account and PA subscription survive.
func (b *Broker) Disconnect(ctx context.Context, id pluginconfig.Identity) error {
	c, s, e := b.Read(ctx, id)
	if e != nil {
		return e
	}
	if c.Digest == "" {
		return nil
	}
	s.Enabled = false
	s.ActivationPending = false
	return b.Save(ctx, id, c, s, "")
}
