package tools

import (
	"fmt"
	"strings"
)

// commandEnv follows BashToolProvider's session -> description -> call order.
// Each command owns a copy, including background processes that outlive a run.
func (d *Dispatcher) commandEnv(args map[string]any) (map[string]string, error) {
	env := make(map[string]string, len(d.env)+1)
	for key, value := range d.env {
		env[key] = value
	}
	if description := textArg(args, "description"); description != "" {
		env["BLADE_TOOL_DESCRIPTION"] = description
	}
	if args["env"] == nil {
		return env, nil
	}
	overrides, ok := args["env"].(map[string]any)
	if !ok {
		return nil, fmt.Errorf("env 必须是对象")
	}
	for key, value := range overrides {
		if key == "" || strings.ContainsAny(key, "=\x00") {
			return nil, fmt.Errorf("环境变量名无效")
		}
		// The old provider accepts JSON scalar values via Python str(), even
		// though its advertised schema asks for strings (for example PORT: 80).
		var text string
		switch value := value.(type) {
		case nil:
			text = "None"
		case bool:
			text = "False"
			if value {
				text = "True"
			}
		case map[string]any, []any:
			return nil, fmt.Errorf("环境变量 %s 的值必须是字符串或标量", key)
		default:
			text = fmt.Sprint(value)
		}
		if strings.ContainsRune(text, 0) {
			return nil, fmt.Errorf("环境变量 %s 的值不能包含 NUL 字节", key)
		}
		env[key] = text
	}
	return env, nil
}
