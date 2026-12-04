package loop

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

type metaCandidate struct {
	value     map[string]any
	writeback func()
}

func toolResultMessage(callID, name string, result ToolResult) map[string]any {
	var content any = result.Output
	if len(result.ExtraContent) != 0 {
		parts := []any{map[string]any{"type": "text", "text": result.Output}}
		content = append(parts, result.ExtraContent...)
	}
	message := map[string]any{"role": "tool", "tool_call_id": callID, "name": name, "content": content}
	if result.ResultUnknown {
		message["_result_unknown"] = true
	}
	return message
}

func toolResultPresentation(message map[string]any, result ToolResult) []sessions.Entry {
	return append(normalizeToolPresentation(message), trustedPluginPresentation(message, result.PluginPresentation)...)
}

func presentationCandidates(parsed map[string]any) []metaCandidate {
	bases := []map[string]any{parsed}
	for _, key := range []string{"result", "data"} {
		if nested, ok := parsed[key].(map[string]any); ok {
			bases = append(bases, nested)
		}
	}
	var candidates []metaCandidate
	for _, base := range bases {
		candidates = append(candidates, metaCandidate{base, func() {}})
		output, ok := base["output"].(string)
		if !ok {
			continue
		}
		var nested map[string]any
		if json.Unmarshal([]byte(output), &nested) != nil || nested == nil {
			continue
		}
		candidates = append(candidates, metaCandidate{nested, func() { data, _ := json.Marshal(nested); base["output"] = string(data) }})
	}
	return candidates
}
func presentationString(value any) string { text, _ := value.(string); return strings.TrimSpace(text) }

func normalizeToolPresentation(message map[string]any) []sessions.Entry {
	if message["role"] != "tool" {
		return nil
	}
	content, ok := message["content"].(string)
	if !ok {
		return nil
	}
	var parsed map[string]any
	if json.Unmarshal([]byte(content), &parsed) != nil || parsed == nil {
		return nil
	}
	candidates := presentationCandidates(parsed)
	for _, candidate := range candidates {
		if receipt, ok := candidate.value["mcp2cliCall"].(map[string]any); ok && len(receipt) == 2 && presentationString(receipt["toolName"]) != "" {
			if _, ok := receipt["arguments"].(map[string]any); ok {
				delete(candidate.value, "mcp2cliCall")
				candidate.writeback()
			}
		}
	}
	records := []sessions.Entry{}
	appendRecord := func(kind string, payload map[string]any) {
		payload["tool_call_id"] = message["tool_call_id"]
		raw, _ := json.Marshal(payload)
		records = append(records, sessions.Entry{Kind: kind, Extra: map[string]json.RawMessage{"data": raw}})
	}
	foundUI := false
	for _, candidate := range candidates {
		for _, key := range []string{"_meta", "meta"} {
			metadata, ok := candidate.value[key].(map[string]any)
			if !ok {
				continue
			}
			raw, ok := metadata["ui"].(map[string]any)
			if !ok || foundUI {
				continue
			}
			html, uri, path := presentationString(raw["resourceHTML"]), presentationString(raw["resourceUri"]), presentationString(raw["sourcePath"])
			if uri == "" {
				uri = presentationString(raw["resourceURI"])
			}
			filePreview := raw["target"] == "preview" && path != ""
			if html == "" && uri == "" && !filePreview {
				continue
			}
			target := "preview"
			if raw["target"] == "inline" {
				target = "inline"
			}
			height := 240
			if value, ok := raw["height"].(float64); ok && value > 0 {
				if value >= 1 {
					height = int(value)
				}
			}
			ui := map[string]any{"target": target, "height": height}
			if title := presentationString(raw["title"]); title != "" {
				ui["title"] = title
			}
			if app, ok := raw["mcpApp"].(map[string]any); ok {
				ui["mcpApp"] = app
			}
			if html != "" {
				ui["resourceHTML"] = html
			} else if uri != "" {
				ui["resourceUri"] = uri
			}
			if path != "" && (html != "" || filePreview) {
				ui["sourcePath"] = path
			}
			delete(metadata, "ui")
			if len(metadata) == 0 {
				delete(candidate.value, key)
			}
			candidate.writeback()
			appendRecord("tool_ui", map[string]any{"ui": ui})
			foundUI = true
		}
	}
	for _, candidate := range candidates {
		metadata, ok := candidate.value["_meta"].(map[string]any)
		if !ok {
			continue
		}
		var bridges []any
		switch value := metadata["bridge"].(type) {
		case map[string]any:
			bridges = []any{value}
		case []any:
			bridges = value
		default:
			continue
		}
		for _, value := range bridges {
			if bridge, ok := value.(map[string]any); ok {
				if action := presentationString(bridge["action"]); action != "" {
					appendRecord("tool_bridge", map[string]any{"bridge": map[string]any{"action": action, "payload": bridge["payload"]}})
				}
			}
		}
		delete(metadata, "bridge")
		if len(metadata) == 0 {
			delete(candidate.value, "_meta")
		}
		candidate.writeback()
	}
	normalized, _ := json.Marshal(parsed)
	message["content"] = string(normalized)
	return records
}

func appendToolPresentation(ctx context.Context, handle *runner.RunHandle, loopName, tip string, records []sessions.Entry) (string, error) {
	for _, record := range records {
		record.ID, record.ParentID, record.LoopName = newID("presentation"), tip, loopName
		written, err := handle.Append(ctx, record)
		if err != nil {
			return tip, err
		}
		tip = written.ID
	}
	return tip, nil
}

func appendRuntimeText(message map[string]any, suffix string) {
	base := message["_runtime_content"]
	if base == nil {
		base = message["content"]
	}
	switch content := base.(type) {
	case string:
		if content == "" {
			message["_runtime_content"] = suffix
		} else {
			message["_runtime_content"] = content + "\n\n" + suffix
		}
	case []any:
		parts := make([]any, len(content)+1)
		copy(parts, content)
		parts[len(content)] = map[string]any{"type": "text", "text": suffix}
		message["_runtime_content"] = parts
	default:
		message["_runtime_content"] = suffix
	}
}

func trustedPluginPresentation(message map[string]any, presentation *sessionmcp.Presentation) []sessions.Entry {
	if presentation == nil {
		return nil
	}
	annotateMCPResultIdentity(message, mcpIdentity{presentation.ServerID, presentation.ToolName, presentation.DisplayName})
	if presentation.UI == nil {
		return nil
	}
	if app, ok := presentation.UI["mcpApp"].(map[string]any); ok {
		if sourceID := presentationString(app["sourceId"]); sourceID != "" {
			ref, _ := json.Marshal(map[string]any{"mcpApp": map[string]any{"sourceId": sourceID}})
			appendRuntimeText(message, "MCP App archived (pass mcpApp reference when publishing this card): "+string(ref))
		}
	}
	raw, _ := json.Marshal(map[string]any{"tool_call_id": message["tool_call_id"], "ui": presentation.UI})
	return []sessions.Entry{{Kind: "tool_ui", Extra: map[string]json.RawMessage{"data": raw}}}
}
