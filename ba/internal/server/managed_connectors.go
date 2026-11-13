package server

import (
	"context"
	"errors"
	"github.com/blade-hq/blade-agent/ba/internal/host/feishu"
	"github.com/blade-hq/blade-agent/ba/internal/host/managedconnectors"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"net/url"
	"sort"
	"strconv"
)

func managedConnectorAdmission(broker *managedconnectors.Broker) func(context.Context, pluginconfig.Identity, sessionmcp.Admission, sessionmcp.Purpose) (sessionmcp.Admission, error) {
	return func(ctx context.Context, id pluginconfig.Identity, admitted sessionmcp.Admission, purpose sessionmcp.Purpose) (sessionmcp.Admission, error) {
		endpoint, token, connectionID, revision, err := broker.Routing(ctx, id, purpose == sessionmcp.CatalogPurpose)
		if err != nil {
			return admitted, err
		}
		admitted.Transport, admitted.URL, admitted.BearerToken = "streamable-http", endpoint, token
		admitted.CredentialRevision = strconv.FormatInt(revision, 10)
		binding, err := broker.PublicBinding(ctx, id)
		if err != nil {
			return admitted, err
		}
		admitted.PublicBinding = &sessionmcp.PublicBinding{ConnectionID: binding.ConnectionID, AppID: binding.AppID, AccountLabel: binding.AccountLabel}
		if purpose != sessionmcp.ConnectionPurpose {
			tools, err := broker.Tools(ctx, id)
			if err != nil {
				return admitted, err
			}
			if tools != nil {
				admitted.IncludeTools = tools
			}
		}
		if broker.Policy().Provider == "feishu" {
			_, state, readErr := broker.Read(ctx, id)
			if readErr != nil {
				return admitted, readErr
			}
			admitted.ManagedOperationEffects = map[string]string{}
			for _, op := range state.OperationRoutes {
				name := op.ToolName
				if name == "" {
					name = op.ID
				}
				admitted.ManagedOperationEffects[name] = op.Effect
			}
			for _, op := range feishu.LegacyOperationRoutes() {
				admitted.ManagedOperationEffects[op.ToolName] = op.Effect
			}
		}
		admitted.FixedArguments = map[string]any{"connection_id": connectionID}
		admitted.DeploymentEndpoint = true
		admitted.ExpandedToolCatalog = true
		admitted.ManagedArtifactFiles = true
		admitted.IsolateDiscoveryFailure = true
		admitted.Sensitive = append(admitted.Sensitive, token)
		return admitted, nil
	}
}

// Only public catalog routing/display fields are used. Grants are never cached here.
func managedConnectorRules(broker *managedconnectors.Broker) func(context.Context, string, string) ([]sessionmcp.ConnectorRule, error) {
	if broker.Policy().Provider != "feishu" {
		return nil
	}
	return func(ctx context.Context, org, user string) ([]sessionmcp.ConnectorRule, error) {
		id := pluginconfig.Identity{OrgID: org, UserID: user}
		_, state, err := broker.Read(ctx, id)
		if err != nil {
			return nil, err
		}
		// Existing bindings can have capability routing without the newer rule
		// directory. Refresh it once through the normal persisted SW view.
		if len(state.OperationRoutes) == 0 && state.ConnectionID != "" {
			if _, err := broker.View(ctx, id, ""); err != nil {
				return nil, err
			}
			if _, state, err = broker.Read(ctx, id); err != nil {
				return nil, err
			}
		}
		return feishuRuleGroups(state.OperationRoutes)
	}
}

func feishuRuleGroups(operations []managedconnectors.OperationRoute) ([]sessionmcp.ConnectorRule, error) {
	if len(operations) == 0 {
		return nil, errors.New("使用规则目录暂不可用，请在飞书连接设置中刷新")
	}
	// Explicit BA aliases override their catalog entries so settings do not
	// change identity when SW starts or stops including an alias in its directory.
	byTool := map[string]managedconnectors.OperationRoute{}
	for _, op := range operations {
		tool := op.ToolName
		if tool == "" {
			tool = op.ID
		}
		byTool[tool] = op
	}
	for _, op := range feishu.LegacyOperationRoutes() {
		byTool[op.ToolName] = op
	}
	groups := map[string]*sessionmcp.ConnectorRule{}
	for _, op := range byTool {
		tool := op.ToolName
		if tool == "" {
			tool = op.ID
		}
		if tool == "connection_connect" || tool == "connection_verify" || tool == "connection_disconnect" {
			continue
		}
		if op.Category == "" || (op.Effect != "read" && op.Effect != "write" && op.Effect != "send" && op.Effect != "delete") {
			return nil, errors.New("使用规则目录缺少分类，请在飞书连接设置中刷新")
		}
		// SW's rich-message endpoint is catalogued as messages/write. It is
		// still the same sending permission as the legacy send/reply endpoints.
		// Keep the existing owner setting authoritative across these spellings.
		switch tool {
		case "message_send", "message_reply", "im_messages_create":
			op.Category, op.CategoryName, op.Effect = "im", "消息", "send"
		}
		key := "feishu:" + url.PathEscape(op.Category) + ":" + op.Effect
		action := map[string]string{"read": "查看", "write": "修改", "send": "发送", "delete": "删除"}[op.Effect]
		label := op.CategoryName
		if label == "" {
			label = op.Category
		}
		category := op.Category
		value := "ask"
		if op.Effect == "read" {
			value = "allow"
		}
		if tool == "im_reactions_create" || tool == "im_reactions_delete" {
			key = "feishu:im:reactions"
			label = "表情回应"
			action = ""
			category = "im"
			value = "ask"
		}
		if groups[key] == nil {
			groups[key] = &sessionmcp.ConnectorRule{ID: key, Label: label + action, Description: "使用此类飞书操作", Default: value, Tools: []string{}, ToolLabels: map[string]string{}, Category: category, CategoryName: op.CategoryName}
		}
		groups[key].ToolLabels[tool] = op.Name
		groups[key].Tools = append(groups[key].Tools, tool)
	}
	keys := []string{}
	for key := range groups {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	result := []sessionmcp.ConnectorRule{}
	for _, key := range keys {
		sort.Strings(groups[key].Tools)
		result = append(result, *groups[key])
	}
	return result, nil
}
