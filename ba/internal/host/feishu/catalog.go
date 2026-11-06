package feishu

import (
	"context"
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/host/managedconnectors"
	"reflect"
	"sort"

	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
)

// Cache only the SW-owned operation -> capability routing, never a schema,
// platform credential or an effective permission that could become stale.
func (b *policy) UpdateCatalog(s *managedconnectors.State, view map[string]any) bool {
	raw, exists := view["operations"]
	if !exists {
		return false
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		return false
	}
	var operations []managedconnectors.OperationRoute
	if json.Unmarshal(encoded, &operations) != nil {
		return false
	}
	next := make(map[string]string, len(operations))
	for _, operation := range operations {
		name := operation.ToolName
		if name == "" {
			name = operation.ID
		}
		capability := operation.CapabilityID
		if capability == "" {
			capability = operation.ID
		}
		if name != "" && capability != "" {
			next[name] = capability
		}
	}
	revision, _ := view["catalog_revision"].(string)
	changed := !reflect.DeepEqual(operations, s.OperationRoutes) || !reflect.DeepEqual(next, s.OperationCapabilities) || revision != s.CatalogRevision
	s.OperationCapabilities, s.CatalogRevision = next, revision
	s.OperationRoutes = operations
	return changed
}

// Tools returns the business operation allowlist for the server's fixed SW
// binding. A pre-catalog state keeps the shipped legacy operations until its
// next View/check/authorization response supplies the authoritative directory.
func (b *policy) Tools(ctx context.Context, id pluginconfig.Identity) ([]string, error) {
	_, s, err := b.Read(ctx, id)
	if err != nil {
		return nil, err
	}
	if b.Policy().Provider != "feishu" {
		return nil, nil
	}
	if s.OperationCapabilities == nil {
		return nil, nil
	}
	set := map[string]bool{}
	for _, name := range legacyTools {
		set[name] = true
	}
	for name := range s.OperationCapabilities {
		if name != "connection_connect" && name != "connection_verify" && name != "connection_disconnect" {
			set[name] = true
		}
	}
	tools := make([]string, 0, len(set))
	for name := range set {
		tools = append(tools, name)
	}
	sort.Strings(tools)
	return tools, nil
}

// BA-owned aliases have explicit stable business groups even when SW omits
// them from its modern operation directory. These are routing facts, not grants.
var legacyOperationRoutes = []managedconnectors.OperationRoute{
	{ToolName: "message_send", Category: "im", CategoryName: "消息", Effect: "send", Name: "发送消息"},
	{ToolName: "message_reply", Category: "im", CategoryName: "消息", Effect: "send", Name: "回复消息"},
	{ToolName: "messages_search", Category: "im", CategoryName: "消息", Effect: "read", Name: "搜索消息"},
	{ToolName: "messages_get", Category: "im", CategoryName: "消息", Effect: "read", Name: "读取消息"},
	{ToolName: "messages_list", Category: "im", CategoryName: "消息", Effect: "read", Name: "列出消息"},
	{ToolName: "message_resource_download", Category: "im", CategoryName: "消息", Effect: "read", Name: "下载消息附件"},
	{ToolName: "messages_read_status", Category: "im", CategoryName: "消息", Effect: "read", Name: "查看消息已读状态"},
	{ToolName: "contacts_search", Category: "contacts", CategoryName: "通讯录", Effect: "read", Name: "搜索联系人"},
	{ToolName: "operations_get", Category: "connection", CategoryName: "连接信息", Effect: "read", Name: "查看操作说明"},
	{ToolName: "connections_get_capabilities", Category: "connection", CategoryName: "连接信息", Effect: "read", Name: "查看已开通能力"},
}
var legacyTools = func() []string {
	tools := make([]string, 0, len(legacyOperationRoutes))
	for _, op := range legacyOperationRoutes {
		tools = append(tools, op.ToolName)
	}
	return tools
}()

func LegacyOperationRoutes() []managedconnectors.OperationRoute {
	return append([]managedconnectors.OperationRoute(nil), legacyOperationRoutes...)
}

func legacyTool(name string) bool {
	for _, tool := range legacyTools {
		if name == tool {
			return true
		}
	}
	return false
}

func (b *policy) Catalog(ctx context.Context, token string, view managedconnectors.View) {
	_, catalog, err := b.SuperWork.Request(ctx, "GET", "/v1/feishu/catalog", token, nil)
	if err != nil {
		view["catalog_unavailable"] = true
		return
	}
	for _, key := range []string{"catalog_revision", "domains", "operations", "capabilities", "permissions", "selected_capabilities"} {
		if value, ok := catalog[key]; ok {
			view[key] = value
		}
	}
}
