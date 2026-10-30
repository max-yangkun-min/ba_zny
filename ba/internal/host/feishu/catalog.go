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
	var operations []struct {
		ID           string `json:"id"`
		ToolName     string `json:"tool_name"`
		CapabilityID string `json:"capability_id"`
	}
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
	changed := !reflect.DeepEqual(next, s.OperationCapabilities) || revision != s.CatalogRevision
	s.OperationCapabilities, s.CatalogRevision = next, revision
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

var legacyTools = []string{"message_send", "message_reply", "messages_search", "messages_get", "messages_list", "message_resource_download", "messages_read_status", "contacts_search", "connections_get_capabilities", "operations_get"}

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
