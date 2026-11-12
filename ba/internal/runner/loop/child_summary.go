package loop

import (
	"encoding/json"
	"fmt"
	"strings"
)

type parentCall struct{ name, arguments string }

func preview(value string, limit int) string {
	runes := []rune(value)
	if len(runes) > limit {
		return string(runes[:limit]) + "..."
	}
	return value
}

func stripProjectedTimestamp(value string) string {
	if loc := leadingTimestampPattern.FindStringIndex(value); loc != nil {
		rest := value[loc[1]:]
		if strings.HasPrefix(rest, "\n") {
			return rest[1:]
		}
		if rest == "" {
			return ""
		}
	}
	return value
}

func parentHistorySummary(messages []any) string {
	var history []map[string]any
	for _, item := range messages {
		encoded, err := json.Marshal(item)
		if err != nil {
			continue
		}
		var message map[string]any
		if json.Unmarshal(encoded, &message) == nil {
			history = append(history, message)
		}
	}
	calls := map[string]parentCall{}
	for _, message := range history {
		if message["role"] != "assistant" {
			continue
		}
		toolCalls, _ := message["tool_calls"].([]any)
		for _, item := range toolCalls {
			call, _ := item.(map[string]any)
			function, _ := call["function"].(map[string]any)
			id, _ := call["id"].(string)
			name, _ := function["name"].(string)
			arguments, _ := function["arguments"].(string)
			if id != "" {
				calls[id] = parentCall{name, arguments}
			}
		}
	}
	var lines []string
	sequence := 0
	for _, message := range history {
		if message["role"] != "tool" {
			continue
		}
		id, _ := message["tool_call_id"].(string)
		call, found := calls[id]
		if !found || call.name == "plan" || call.name == "confirm_plan" || call.name == "ExitPlanMode" {
			continue
		}
		sequence++
		content, _ := message["content"].(string)
		content = stripProjectedTimestamp(content)
		var args map[string]any
		_ = json.Unmarshal([]byte(call.arguments), &args)
		file, _ := args["file_path"].(string)
		if file == "" {
			file, _ = args["path"].(string)
		}
		if file == "" {
			file = "?"
		}
		switch call.name {
		case "Read", "builtin:Read":
			lines = append(lines, fmt.Sprintf("%d. `Read` 读取了文件 `%s`", sequence, file))
		case "Write", "builtin:Write", "Edit", "builtin:Edit":
			verb := "编辑"
			if strings.Contains(call.name, "Write") {
				verb = "写入"
			}
			lines = append(lines, fmt.Sprintf("%d. `%s` %s了文件 `%s`", sequence, call.name, verb, file))
		case "Agent", "fork:Agent":
			description, _ := args["description"].(string)
			skill, _ := args["skill_id"].(string)
			label := "任务「" + description + "」"
			if skill != "" {
				label = "技能 [" + skill + "]"
			}
			lines = append(lines, fmt.Sprintf("%d. `Agent` 派生子智能体执行%s", sequence, label),
				"   结果摘要："+preview(content, 300))
		default:
			lines = append(lines, fmt.Sprintf("%d. `%s(%s)`", sequence, call.name, preview(call.arguments, 200)),
				"   → "+preview(content, 200))
		}
	}
	if len(lines) == 0 {
		return ""
	}
	return "# 父智能体操作历史\n\n以下是父智能体在派生你之前已完成的操作摘要。如需查看详细内容，可用 `Read` 工具读取相关文件。\n\n" + strings.Join(lines, "\n")
}
