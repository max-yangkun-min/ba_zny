package serverapi

import "encoding/json"

// Call descriptions belong to the runtime unless the tool already declares the field.
func installToolDescriptions(tools []json.RawMessage, names map[string]string, intentOnly map[string]bool) (map[string]bool, error) {
	if intentOnly == nil {
		intentOnly = map[string]bool{}
	}
	for i, raw := range tools {
		var definition map[string]any
		if err := json.Unmarshal(raw, &definition); err != nil {
			return nil, err
		}
		function, ok := definition["function"].(map[string]any)
		if !ok {
			continue
		}
		parameters, ok := function["parameters"].(map[string]any)
		if !ok {
			parameters = map[string]any{"type": "object"}
			function["parameters"] = parameters
		}
		properties, ok := parameters["properties"].(map[string]any)
		if !ok {
			properties = map[string]any{}
			parameters["properties"] = properties
		}
		if _, exists := properties["description"]; exists {
			continue
		}
		properties["description"] = map[string]any{"type": "string", "description": "用一句简短自然的话说明本次调用：已观察到的事实或当前缺少的信息，以及因此作出的下一步决定。不要编造尚未获得的结果。"}
		required, _ := parameters["required"].([]any)
		parameters["required"] = append(required, "description")
		name, _ := function["name"].(string)
		intentOnly[names[name]] = true
		encoded, err := json.Marshal(definition)
		if err != nil {
			return nil, err
		}
		tools[i] = encoded
	}
	return intentOnly, nil
}
