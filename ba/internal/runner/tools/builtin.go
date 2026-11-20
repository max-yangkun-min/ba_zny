package tools

import (
	"encoding/json"
	"fmt"
	"strings"
	"unicode"

	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
)

func builtinError(message, code string) loop.ToolResult {
	data, _ := json.Marshal(map[string]string{"error": message, "error_code": code})
	return loop.ToolResult{Output: string(data), IsError: true}
}

func askUserQuestion(callID string, args map[string]any) loop.ToolResult {
	questions, ok := decodeQuestions(args["questions"])
	if !ok {
		return builtinError("questions 必须直接传 JSON 数组，不能传无法解析的字符串", "invalid_questions")
	}
	if len(questions) == 0 || len(questions) > 4 {
		message := "questions 不能为空"
		if len(questions) > 4 {
			message = "questions 最多支持 4 个"
		}
		return builtinError(message, "invalid_questions")
	}
	normalized := make([]map[string]any, 0, len(questions))
	for index, item := range questions {
		q, ok := item.(map[string]any)
		if !ok {
			return builtinError(fmt.Sprintf("第 %d 个问题格式不正确", index+1), "invalid_questions")
		}
		question, _ := q["question"].(string)
		if strings.TrimSpace(question) == "" {
			return builtinError(fmt.Sprintf("第 %d 个问题缺少问题文本", index+1), "invalid_questions")
		}
		rawOptions, present := q["options"]
		if !present {
			rawOptions = []any{}
		}
		options, ok := rawOptions.([]any)
		if !ok {
			return builtinError(fmt.Sprintf("第 %d 个问题的选项必须是数组", index+1), "invalid_questions")
		}
		if len(options) < 2 || len(options) > 4 {
			limit := "至少需要 2 个选项"
			if len(options) > 4 {
				limit = "最多支持 4 个选项"
			}
			return builtinError(fmt.Sprintf("第 %d 个问题%s", index+1, limit), "invalid_questions")
		}
		choices := make([]map[string]string, 0, len(options))
		for optionIndex, raw := range options {
			var label, description string
			switch value := raw.(type) {
			case string:
				label = strings.TrimSpace(value)
			case map[string]any:
				label, _ = value["label"].(string)
				label = strings.TrimSpace(label)
				description, _ = value["description"].(string)
			default:
				return builtinError(fmt.Sprintf("第 %d 个问题的第 %d 个选项格式不正确", index+1, optionIndex+1), "invalid_questions")
			}
			if label == "" {
				return builtinError(fmt.Sprintf("第 %d 个问题的第 %d 个选项缺少标题", index+1, optionIndex+1), "invalid_questions")
			}
			choices = append(choices, map[string]string{"label": label, "description": description})
		}
		multi, _ := q["multiSelect"].(bool)
		legacy, _ := q["multi_select"].(bool)
		normalized = append(normalized, map[string]any{"question": strings.TrimSpace(question), "options": choices, "multiSelect": multi || legacy})
	}
	data, _ := json.Marshal(map[string]any{"questions": normalized})
	result := loop.ToolResult{Output: string(data)}
	if callID != "" {
		arguments := map[string]any{"questions": normalized}
		if description, ok := args["description"].(string); ok {
			arguments["description"] = description
		}
		result.Pause = map[string]any{"name": "builtin:AskUserQuestion", "arguments": arguments, "tool_call_id": callID}
	}
	return result
}

func decodeQuestions(value any) ([]any, bool) {
	if questions, ok := value.([]any); ok {
		return questions, true
	}
	text, ok := value.(string)
	if !ok {
		return nil, false
	}
	var decoded any = strings.TrimSpace(text)
	for range 2 {
		encoded, ok := decoded.(string)
		if !ok || encoded == "" {
			return nil, false
		}
		if err := json.Unmarshal([]byte(encoded), &decoded); err != nil {
			repaired, changed := repairUnescapedQuestionQuotes(encoded)
			if !changed || json.Unmarshal([]byte(repaired), &decoded) != nil {
				return nil, false
			}
		}
		if questions, ok := decoded.([]any); ok {
			return questions, true
		}
	}
	return nil, false
}

func repairUnescapedQuestionQuotes(value string) (string, bool) {
	runes := []rune(value)
	var output strings.Builder
	inString, escaped, changed := false, false, false
	for index, char := range runes {
		if !inString {
			output.WriteRune(char)
			if char == '"' {
				inString = true
			}
			continue
		}
		if escaped {
			output.WriteRune(char)
			escaped = false
			continue
		}
		if char == '\\' {
			output.WriteRune(char)
			escaped = true
			continue
		}
		if char != '"' {
			output.WriteRune(char)
			continue
		}
		next := index + 1
		for next < len(runes) && unicode.IsSpace(runes[next]) {
			next++
		}
		if next == len(runes) || strings.ContainsRune(`,:}]`, runes[next]) {
			output.WriteRune(char)
			inString = false
		} else {
			output.WriteString(`\"`)
			changed = true
		}
	}
	return output.String(), changed
}
