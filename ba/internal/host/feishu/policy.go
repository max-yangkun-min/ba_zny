package feishu

import (
	"context"
	"errors"
	"github.com/blade-hq/blade-agent/ba/internal/host/managedconnectors"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"net/url"
	"slices"
)

const Name = managedconnectors.Name

// NewBroker 为飞书装配独立的权限策略。
func NewBroker(store *pluginconfig.Store, client *managedconnectors.SuperWorkClient) *managedconnectors.Broker {
	b := &managedconnectors.Broker{Store: store, SuperWork: client}
	b.Feishu = &policy{Broker: b}
	return b
}

type policy struct{ *managedconnectors.Broker }

func (b *policy) Authorize(ctx context.Context, id pluginconfig.Identity, digest, presented string, a managedconnectors.Action) (managedconnectors.View, error) {
	c, s, e := b.Read(ctx, id)
	if e != nil {
		return nil, e
	}
	token, e := managedconnectors.Credential(s.PAT, presented)
	if e != nil {
		return nil, e
	}
	if a.Action != "remove" && a.ExpectedConnectionID != "" && a.ExpectedConnectionID != s.ConnectionID {
		return nil, errors.New("飞书连接已更换，请重新发起原任务")
	}
	if a.Action == "remove" {
		return b.Remove(ctx, id, c, s, token, a.ExpectedConnectionID)
	}
	if c.Digest == "" || (s.ConnectionID == "" && c.Digest != digest) {
		c, e = b.Store.BeginConnection(ctx, id, Name, digest, 0)
		if e != nil {
			return nil, e
		}
	}
	if s.ConnectionID == "" {
		if a.Action != "app" && a.Action != "plan" && a.Action != "authorize" {
			return nil, managedconnectors.ErrRequired
		}
		_, created, e := b.SuperWork.Request(ctx, "POST", "/v1/connections", token, map[string]any{"provider": "feishu"})
		if e != nil {
			return nil, e
		}
		s.ConnectionID, _ = created["connection_id"].(string)
		if s.ConnectionID == "" {
			return nil, errors.New("SW 未返回飞书连接标识")
		}
		s.ActivationPending = true
		s.UpdatePublicBinding(created)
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
	_, result, e := b.SuperWork.Request(ctx, method, path, token, body)
	if e != nil {
		return nil, e
	}
	if a.Action == "finish" && result["error"] != nil {
		// SW may keep a ready connection while reporting a failed authorization
		// step. Its remote changes are not rolled back, but that result must not
		// commit BA execution authority. Read current enablement in case the user
		// disabled this binding while the SW request was in flight.
		_, current, readErr := b.Read(ctx, id)
		if readErr != nil {
			return nil, readErr
		}
		return current.LocalView(result), nil
	}
	if (a.Action == "app" || a.Action == "authorize") && !s.Enabled && s.AppID == "" {
		if appID, _ := result["app_id"].(string); appID == "" && result["connected"] != true && result["error"] == nil {
			// Resuming an abandoned connection_id that has never bound an app is still initial activation.
			s.ActivationPending = true
		}
	}
	s.UpdatePublicBinding(result)
	b.UpdateCatalog(s, result)
	if a.Action == "finish" {
		connected, _ := result["connected"].(bool)
		if !connected {
			_, current, readErr := b.Read(ctx, id)
			if readErr != nil {
				return nil, readErr
			}
			return current.LocalView(result), errors.New("飞书尚无可启用的能力，请完成至少一项授权")
		}
		// Explicit finish commits connection enablement and the event selection.
		// Individual tool permissions remain owned by SW and Feishu.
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
	if e = b.Save(ctx, id, c, s, s.AccountLabel); e != nil {
		return nil, e
	}
	return s.LocalView(result), nil
}
func (b *policy) CheckTool(ctx context.Context, id pluginconfig.Identity, tool string, args map[string]any) error {
	_, s, e := b.Read(ctx, id)
	if e != nil {
		return e
	}
	if !s.Enabled {
		return managedconnectors.ErrRequired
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
	if tool == "messages_search" || tool == "message_resource_download" && args["identity"] == "bot" {
		if args["identity"] == "bot" {
			// Reading existing messages does not subscribe to new events.
			if tool == "message_resource_download" {
				capability = "bot_read_resources"
			} else {
				capability = "bot_read_messages"
			}
		} else {
			capability = "user_search"
		}
	}
	if (tool == "messages_get" || tool == "messages_list") && args["identity"] == "bot" {
		capability = "bot_read_messages"
		if tool == "messages_list" && args["chat_type"] == "group" {
			capability = "bot_read_group_history"
		}
	}
	if (tool == "messages_get" || tool == "messages_list" || tool == "message_resource_download") && args["identity"] != "bot" {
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
