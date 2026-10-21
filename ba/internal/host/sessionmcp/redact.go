package sessionmcp

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func redactText(text string, secrets []string) string {
	// Match the longest original token and never reprocess replacement text.
	ordered := append([]string(nil), secrets...)
	sort.Slice(ordered, func(i, j int) bool { return len(ordered[i]) > len(ordered[j]) })
	pairs := make([]string, 0, 2*len(ordered))
	for _, secret := range ordered {
		if secret != "" {
			pairs = append(pairs, secret, "[已隐藏]")
		}
	}
	if len(pairs) == 0 {
		return text
	}
	return strings.NewReplacer(pairs...).Replace(text)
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
		clean := make(map[string]any, len(value))
		for key, item := range value {
			clean[redactText(key, secrets)] = redactValue(item, secrets)
		}
		return clean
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
func redactAnnotations(annotations *mcp.Annotations, secrets []string) {
	if annotations == nil {
		return
	}
	annotations.LastModified = redactText(annotations.LastModified, secrets)
	for i, role := range annotations.Audience {
		annotations.Audience[i] = mcp.Role(redactText(string(role), secrets))
	}
	if _, hidden := redactValue(annotations.Priority, secrets).(string); hidden {
		annotations.Priority = 0
	}
}

func redactResource(resource *mcp.ResourceContents, secrets []string) {
	if resource == nil {
		return
	}
	resource.Meta = nil
	resource.URI = redactText(resource.URI, secrets)
	resource.MIMEType = redactText(resource.MIMEType, secrets)
	resource.Text = redactText(resource.Text, secrets)
	// Resource text may also use the protocol's base64 blob representation.
	if len(resource.Blob) > 0 && utf8.Valid(resource.Blob) {
		resource.Blob = []byte(redactText(string(resource.Blob), secrets))
	}
}

func redactResult(result *mcp.CallToolResult, secrets []string) {
	result.Meta = nil
	for _, content := range result.Content {
		switch item := content.(type) {
		case *mcp.TextContent:
			item.Text = redactText(item.Text, secrets)
			item.Meta = nil
			redactAnnotations(item.Annotations, secrets)
		case *mcp.ImageContent:
			item.Meta = nil
			redactAnnotations(item.Annotations, secrets)
			item.MIMEType = redactText(item.MIMEType, secrets)
		case *mcp.AudioContent:
			item.Meta = nil
			redactAnnotations(item.Annotations, secrets)
			item.MIMEType = redactText(item.MIMEType, secrets)
		case *mcp.ResourceLink:
			item.Meta = nil
			redactAnnotations(item.Annotations, secrets)
			item.URI = redactText(item.URI, secrets)
			item.Name = redactText(item.Name, secrets)
			item.Title = redactText(item.Title, secrets)
			item.Description = redactText(item.Description, secrets)
			item.MIMEType = redactText(item.MIMEType, secrets)
			for i := range item.Icons {
				icon := &item.Icons[i]
				icon.Source = redactText(icon.Source, secrets)
				icon.MIMEType = redactText(icon.MIMEType, secrets)
				for n := range icon.Sizes {
					icon.Sizes[n] = redactText(icon.Sizes[n], secrets)
				}
				icon.Theme = mcp.IconTheme(redactText(string(icon.Theme), secrets))
			}
		case *mcp.EmbeddedResource:
			item.Meta = nil
			redactAnnotations(item.Annotations, secrets)
			redactResource(item.Resource, secrets)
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
	raw, _ = json.Marshal(tool.OutputSchema)
	if json.Unmarshal(raw, &schema) == nil {
		tool.OutputSchema = redactValue(schema, secrets)
	}
	tool.Meta = safeToolMeta(mcp.Meta(redactValue(map[string]any(tool.Meta), secrets).(map[string]any)))
}
