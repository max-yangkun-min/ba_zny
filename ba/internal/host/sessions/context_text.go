package sessions

import (
	"encoding/json"
	"strings"
)

const legacyPluginCatalogIntro = "Available plugin and session MCP sources and discovered tool names (use plugin_inspect for schemas before plugin_run):\n"
const legacyToolVersionIntro = "工具说明版本变化时，历史中的说明可能已过时，使用前请重新 lazy_tool_search；版本尚未确认的来源也请先搜索。版本未变且说明仍在上下文中时可直接调用。"
const toolUpdateIntro = "工具说明更新时目录会自动刷新，历史中的说明可能已过时；若参数或说明不匹配，请重新 lazy_tool_search 获取最新定义。"

// IsRetiredModelContext excludes two platform reminders that duplicate frozen
// input/tool timestamps or the actual available tools. It never filters user text.
func IsRetiredModelContext(entry Entry) bool {
	if entry.Kind != "context" {
		return false
	}
	var source struct {
		Kind string `json:"kind"`
		Key  string `json:"key"`
	}
	if json.Unmarshal(entry.Extra["source"], &source) != nil {
		return false
	}
	return source.Kind == "date-info" && source.Key == "today" || source.Kind == "runtime-context" && source.Key == "web-capabilities"
}

// ModelContextContent only changes model-facing text of known platform sources.
// Stored content, source versions and revisions remain the historical truth.
func ModelContextContent(entry Entry, content any) any {
	if entry.Kind != "context" {
		return content
	}
	var source map[string]any
	if json.Unmarshal(entry.Extra["source"], &source) != nil || source["kind"] != "runtime-context" {
		return content
	}
	text, ok := content.(string)
	if !ok || strings.HasPrefix(text, "<context_removed ") {
		return content
	}
	switch source["key"] {
	case "plugin_catalog":
		// The retired contributor published complete values. Prefer its full value
		// for old deltas; never interpret arbitrary SDK JSON as a plugin catalog.
		var data map[string]any
		_ = json.Unmarshal(entry.Extra["data"], &data)
		if data["action"] == "removed" {
			return content
		}
		raw := text
		if full, ok := data["full_content"].(string); ok {
			raw = full
		}
		start := strings.Index(raw, legacyPluginCatalogIntro)
		if start < 0 {
			return content
		}
		raw = strings.TrimSpace(raw[start+len(legacyPluginCatalogIntro):])
		raw = strings.TrimSuffix(raw, "\n</context_snapshot>")
		var sources []struct {
			ID          string   `json:"id"`
			Description string   `json:"description"`
			Status      string   `json:"status"`
			Tools       []string `json:"tools"`
		}
		if json.Unmarshal([]byte(raw), &sources) != nil {
			return content
		}
		lines := []string{"插件与会话工具来源："}
		for _, item := range sources {
			line := "- " + item.ID
			if item.Status != "" {
				line += "（" + item.Status + "）"
			}
			if item.Description != "" {
				line += "：" + item.Description
			}
			lines = append(lines, line)
			if len(item.Tools) > 0 {
				lines = append(lines, "  工具："+strings.Join(item.Tools, "、"))
			}
		}
		return formatBaselineSnapshot(source, data["display"], strings.Join(lines, "\n"))
	case "lazy_tool_catalog":
		if !strings.Contains(text, "工具说明版本") {
			return content
		}
		lines := strings.Split(text, "\n")
		kept := make([]string, 0, len(lines))
		for _, line := range lines {
			body := strings.TrimLeft(line, " +-*")
			if strings.HasPrefix(body, "工具说明版本：") {
				continue
			}
			kept = append(kept, strings.ReplaceAll(line, legacyToolVersionIntro, toolUpdateIntro))
		}
		return strings.Join(kept, "\n")
	}
	return content
}
