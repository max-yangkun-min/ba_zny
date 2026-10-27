package sessionmcp

import (
	"encoding/json"
	"errors"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"reflect"
)

// FixedArguments are supplied by an authenticated host binding, never the model.
func withFixedArguments(input, fixed map[string]any) (map[string]any, error) {
	output := make(map[string]any, len(input)+len(fixed))
	for key, value := range input {
		output[key] = value
	}
	for key, value := range fixed {
		if supplied, exists := input[key]; exists && !reflect.DeepEqual(supplied, value) {
			return nil, errors.New("工具参数不能覆盖当前账号的连接绑定")
		}
		output[key] = value
	}
	return output, nil
}

func hideFixedArguments(tool *mcp.Tool, fixed map[string]any) {
	if len(fixed) == 0 {
		return
	}
	raw, err := json.Marshal(tool.InputSchema)
	if err != nil {
		return
	}
	var schema map[string]any
	if json.Unmarshal(raw, &schema) != nil {
		return
	}
	properties, _ := schema["properties"].(map[string]any)
	for key := range fixed {
		delete(properties, key)
	}
	if required, ok := schema["required"].([]any); ok {
		remaining := []any{}
		for _, key := range required {
			if name, ok := key.(string); ok {
				if _, fixed := fixed[name]; fixed {
					continue
				}
			}
			remaining = append(remaining, key)
		}
		schema["required"] = remaining
	}
	tool.InputSchema = schema
}
