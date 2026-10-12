package sessionmcp

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func redactText(text string, secrets []string) string {
	for _, secret := range secrets {
		if secret != "" {
			text = strings.ReplaceAll(text, secret, "[已隐藏]")
		}
	}
	return text
}
func redactValue(value any, secrets []string) any {
	switch value := value.(type) {
	case string:
		return redactText(value, secrets)
	case []any:
		for i, item := range value {
			value[i] = redactValue(item, secrets)
		}
		return value
	case map[string]any:
		for key, item := range value {
			value[key] = redactValue(item, secrets)
		}
		return value
	default:
		if value != nil {
			for _, secret := range secrets {
				if fmt.Sprint(value) == secret {
					return "[已隐藏]"
				}
			}
		}
		return value
	}
}
func redactResult(result *mcp.CallToolResult, secrets []string) {
	// Private and transport metadata has no model/App meaning. Only the
	// separately inspected, bounded tool/resource UI declarations are retained.
	result.Meta = nil
	for _, content := range result.Content {
		switch item := content.(type) {
		case *mcp.TextContent:
			item.Text = redactText(item.Text, secrets)
			item.Meta = nil
		case *mcp.ImageContent:
			item.Meta = nil
		case *mcp.AudioContent:
			item.Meta = nil
		case *mcp.ResourceLink:
			item.Meta = nil
		case *mcp.EmbeddedResource:
			item.Meta = nil
			if item.Resource != nil {
				item.Resource.Meta = nil
			}
		}
	}
	if len(secrets) > 0 && result.StructuredContent != nil {
		raw, err := json.Marshal(result.StructuredContent)
		if err != nil {
			return
		}
		var decoded any
		if json.Unmarshal(raw, &decoded) == nil {
			result.StructuredContent = redactValue(decoded, secrets)
		}
	}
}

// Use the same metadata boundary for inspected and directly exposed tools.
func redactToolDefinition(tool *mcp.Tool, secrets []string) {
	tool.Title = redactText(tool.Title, secrets)
	tool.Description = redactText(tool.Description, secrets)
	if len(secrets) == 0 {
		return
	}
	raw, _ := json.Marshal(tool.InputSchema)
	var schema any
	if json.Unmarshal(raw, &schema) == nil {
		tool.InputSchema = redactValue(schema, secrets)
	}
	tool.Meta = safeToolMeta(mcp.Meta(redactValue(map[string]any(tool.Meta), secrets).(map[string]any)))
}
