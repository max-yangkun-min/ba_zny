package feishu

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/blade-hq/blade-agent/ba/internal/host/managedconnectors"
	"net/url"
)

type capabilityAuthorizationRequired struct {
	connection, app, operation, capability string
	details                                map[string]any
}

func (e *capabilityAuthorizationRequired) Error() string {
	if e.details["mode"] == "manual" || e.details["mode"] == "enable" {
		if action, ok := e.details["next_action"].(string); ok {
			return action
		}
	}
	return "当前操作需要补充飞书授权；请在聊天授权卡片中完成后继续，不要重复已完成的业务操作"
}

func (e *capabilityAuthorizationRequired) ConnectorAuthorization() map[string]any {
	r := e.details
	if r == nil {
		r = map[string]any{}
	}
	r["connector"], r["connection_id"], r["app_id"], r["operation"], r["capabilities"] = Name, e.connection, e.app, e.operation, []string{e.capability}
	return r
}

// SW owns exact scopes and whether consent is possible. Local activation alone
// is not evidence that a Feishu permission is missing.
func (b *policy) operationRecovery(ctx context.Context, s *managedconnectors.State, tool, capability string) error {
	_, plan, err := b.SuperWork.Request(ctx, "POST", "/v1/connections/"+url.PathEscape(s.ConnectionID)+"/authorization-plans", s.PAT, map[string]any{"capabilities": []string{capability}})
	if err != nil {
		return errors.New("本操作尚未在此助手启用，无法核实飞书权限；请在连接器设置重新检查，暂不生成授权二维码")
	}
	raw, _ := json.Marshal(plan["recovery_requirements"])
	var items []map[string]any
	if json.Unmarshal(raw, &items) == nil {
		for _, r := range items {
			ids, _ := json.Marshal(r["capabilities"])
			var capabilities []string
			_ = json.Unmarshal(ids, &capabilities)
			if len(capabilities) == 1 && capabilities[0] == capability && r["connection_id"] == s.ConnectionID && r["app_id"] == s.AppID {
				return &capabilityAuthorizationRequired{connection: s.ConnectionID, app: s.AppID, operation: tool, capability: capability, details: r}
			}
		}
	}
	// Selection controls subscriptions, not permission to execute an operation.
	return nil
}
