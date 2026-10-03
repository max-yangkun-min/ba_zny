package loop

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
)

var argumentFence = regexp.MustCompile("(?is)```(?:json)?\\s*(.*?)```")

// parseToolArguments preserves the retained Python parser's bounded tolerance:
// fenced/wrapped JSON and a missing tail can be repaired, invalid input cannot
// silently become a real tool invocation with empty arguments.
func parseToolArguments(raw string) (map[string]any, error) {
	text := strings.TrimSpace(raw)
	if text == "" {
		return map[string]any{}, nil
	}
	for _, match := range argumentFence.FindAllStringSubmatch(text, -1) {
		value := strings.TrimSpace(match[1])
		if strings.HasPrefix(value, "{") || strings.HasPrefix(value, "[") {
			text = value
			break
		}
	}
	if !strings.HasPrefix(text, "{") && !strings.HasPrefix(text, "[") {
		if start := strings.IndexAny(text, "{["); start >= 0 {
			candidate := text[start:]
			var decoded any
			decoder := json.NewDecoder(strings.NewReader(candidate))
			if err := decoder.Decode(&decoded); err == nil {
				text = candidate[:decoder.InputOffset()]
			} else {
				text = candidate
			}
		}
	}
	var value any
	err := json.Unmarshal([]byte(text), &value)
	if err != nil {
		var syntax *json.SyntaxError
		if errors.As(err, &syntax) && syntax.Offset >= int64(len(text)*8/10) {
			if repaired, ok := repairArgumentTail(text); ok {
				err = json.Unmarshal([]byte(repaired), &value)
			}
		}
	}
	if err != nil {
		return nil, err
	}
	object, ok := value.(map[string]any)
	if !ok {
		return nil, errors.New("expected a JSON object")
	}
	return object, nil
}
func repairArgumentTail(text string) (string, bool) {
	text = strings.TrimRight(text, " \t\r\n")
	if text == "" || strings.ContainsRune(":,{[", rune(text[len(text)-1])) {
		return "", false
	}
	var stack []byte
	quoted, escape := false, false
	quoteStart := 0
	for index, char := range []byte(text) {
		if quoted {
			if escape {
				escape = false
			} else if char == '\\' {
				escape = true
			} else if char == '"' {
				quoted = false
			}
			continue
		}
		switch char {
		case '"':
			quoted = true
			quoteStart = index
		case '{':
			stack = append(stack, '}')
		case '[':
			stack = append(stack, ']')
		case '}', ']':
			if len(stack) == 0 || stack[len(stack)-1] != char {
				return "", false
			}
			stack = stack[:len(stack)-1]
		}
	}
	if escape {
		return "", false
	}
	var suffix strings.Builder
	if quoted {
		// Python JSONDecodeError points at the opening quote for an unfinished
		// string, not EOF. Do not broaden its near-tail repair allowance.
		if utf8.RuneCountInString(text[:quoteStart]) < utf8.RuneCountInString(text)*8/10 {
			return "", false
		}
		suffix.WriteByte('"')
	}
	for i := len(stack) - 1; i >= 0; i-- {
		suffix.WriteByte(stack[i])
	}
	if suffix.Len() == 0 {
		return "", false
	}
	return text + suffix.String(), true
}

func sanitizeToolArguments(answer *llm.Message) map[string]ToolResult {
	failures := make(map[string]ToolResult)
	for index := range answer.ToolCalls {
		call := &answer.ToolCalls[index]
		arguments, err := parseToolArguments(call.Function.Arguments)
		if err != nil {
			payload, _ := json.Marshal(map[string]string{"error": fmt.Sprintf("Invalid arguments for tool '%s': %v", call.Function.Name, err)})
			failures[call.ID] = ToolResult{Output: string(payload), IsError: true}
			call.Function.Arguments = "{}"
		} else {
			encoded, _ := json.Marshal(arguments)
			call.Function.Arguments = string(encoded)
		}
	}
	return failures
}
