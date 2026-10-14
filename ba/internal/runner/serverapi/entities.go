package serverapi

import (
	"context"
	"encoding/json"
	"strings"
)

func (c *Client) resolveEntities(ctx context.Context, lookup Lookup, refs json.RawMessage) json.RawMessage {
	if len(refs) == 0 || string(refs) == "null" {
		refs = json.RawMessage(`[]`)
	}
	var selected []map[string]any
	if json.Unmarshal(refs, &selected) == nil {
		plugins := make([]map[string]any, 0, len(selected))
		for _, ref := range selected {
			if ref["provider"] == "plugin" {
				plugins = append(plugins, ref)
			}
		}
		refs, _ = json.Marshal(plugins)
		selected = plugins
	}
	if len(selected) == 0 {
		snapshot, _ := json.Marshal(map[string]any{"refs": []any{}, "content": ""})
		return snapshot
	}
	gateway := *c
	gateway.baseURL = c.pluginURL
	var snapshot json.RawMessage
	err := gateway.post(ctx, "/api/internal/runner/plugins/context", map[string]any{"session_id": lookup.SessionID, "refs": refs}, &snapshot)
	if err != nil {
		snapshot, _ = json.Marshal(map[string]any{"refs": refs, "content": "所选插件条目读取失败，请如实告知用户；先前选择内容不再适用。"})
	}
	return snapshot
}
func entityAtom(input json.RawMessage) Atom {
	atom := Atom{Name: "plugin_entities", Order: 56, Status: "absent", UpdateFormat: "snapshot", InjectionPolicy: "refresh"}
	var value struct {
		PluginContext *struct {
			Refs    json.RawMessage `json:"refs"`
			Content string          `json:"content"`
			Version string          `json:"version"`
		} `json:"plugin_context"`
	}
	if json.Unmarshal(input, &value) != nil || value.PluginContext == nil || strings.TrimSpace(value.PluginContext.Content) == "" {
		return atom
	}
	atom.Status = "present"
	atom.Value = &ContextValue{Content: value.PluginContext.Content, Source: map[string]any{"kind": "plugin-entities", "key": "selection", "form": "diff", "version": value.PluginContext.Version, "data": map[string]any{"refs": value.PluginContext.Refs, "replace_previous": true}}, Display: map[string]any{}}
	return atom
}
