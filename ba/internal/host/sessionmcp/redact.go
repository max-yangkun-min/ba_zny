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

const (
	maxAppMetaDepth   = 16
	maxAppMetaNodes   = 4096
	maxAppMetaBytes   = 512 << 10
	maxAppResultBytes = 2 << 20
)

func isReservedAppMetaKey(key string) bool {
	if key == "ui" || strings.HasPrefix(key, Namespace) || strings.HasPrefix(key, "blade.") {
		return true
	}
	switch strings.ToLower(key) {
	case "auth", "credentials", "authorization", "token", "secret", "secrets":
		return true
	default:
		return false
	}
}

func cloneBoundedValue(value any, secrets []string, depth int, nodes *int) (any, bool) {
	if depth > maxAppMetaDepth {
		return nil, false
	}
	*nodes++
	if *nodes > maxAppMetaNodes {
		return nil, false
	}
	switch v := value.(type) {
	case nil:
		return nil, true
	case string:
		return redactText(v, secrets), true
	case bool, float64, float32, int, int64, int32, uint, uint64, uint32, json.Number:
		return redactValue(v, secrets), true
	case []any:
		if len(v) > maxAppMetaNodes-*nodes {
			return nil, false
		}
		out := make([]any, len(v))
		for i, item := range v {
			cleaned, ok := cloneBoundedValue(item, secrets, depth+1, nodes)
			if !ok {
				return nil, false
			}
			out[i] = cleaned
		}
		return out, true
	case map[string]any:
		if len(v) > maxAppMetaNodes-*nodes {
			return nil, false
		}
		out := make(map[string]any, len(v))
		for key, item := range v {
			if isReservedAppMetaKey(key) {
				continue
			}
			cleaned, ok := cloneBoundedValue(item, secrets, depth+1, nodes)
			if !ok {
				return nil, false
			}
			out[redactText(key, secrets)] = cleaned
		}
		return out, true
	default:
		// Reject non-JSON Go structs or custom containers so nested keys and
		// values cannot bypass recursive key filtering, redaction, or budgets.
		return nil, false
	}
}

// sanitizeAppMeta keeps non-platform business metadata for the archived/live
// MCP App view while stripping Blade internal namespaces, forged UI routing,
// credential keys, known secrets, non-JSON values, and oversized/deeply nested payloads.
func sanitizeAppMeta(raw mcp.Meta, secrets []string) mcp.Meta {
	if len(raw) == 0 || len(raw) > maxAppMetaNodes {
		return nil
	}
	nodes := 0
	clean := make(mcp.Meta, len(raw))
	for key, value := range raw {
		if isReservedAppMetaKey(key) {
			continue
		}
		cleaned, ok := cloneBoundedValue(value, secrets, 1, &nodes)
		if !ok {
			return nil
		}
		clean[redactText(key, secrets)] = cleaned
	}
	if len(clean) == 0 {
		return nil
	}
	encoded, err := json.Marshal(clean)
	if err != nil || len(encoded) > maxAppMetaBytes {
		return nil
	}
	return clean
}

func cloneAppResult(redacted *mcp.CallToolResult, appMeta mcp.Meta) *mcp.CallToolResult {
	if redacted == nil {
		return nil
	}
	copyResult := *redacted
	copyResult.Meta = appMeta
	return &copyResult
}

func validateAppResultBudget(result *mcp.CallToolResult) error {
	if result == nil {
		return nil
	}
	raw, err := json.Marshal(result)
	if err != nil {
		return err
	}
	if len(raw) > maxAppResultBytes {
		return fmt.Errorf("应用结果超过上限")
	}
	return nil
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
