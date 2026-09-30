package tools

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path"
	"sort"
	"strings"
	"sync"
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

// Some models serialize questions as a JSON string but leave quotation marks
// inside question text unescaped. Match the narrow repair used by the Python
// tool: escape only quotes that cannot close the current JSON string.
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

func (d *Dispatcher) exitPlanMode(ctx context.Context, callID string, args map[string]any) loop.ToolResult {
	planPath := d.planPath()
	info, err := d.execution.Stat(ctx, planPath)
	if err != nil {
		return builtinError("读取计划失败，请稍后重试", "plan_read_failed")
	}
	plan := "（未找到 PLAN.yaml）"
	if info.Exists {
		content, err := d.execution.ReadFile(ctx, planPath, 20<<20)
		if err != nil {
			return builtinError("读取计划失败，请稍后重试", "plan_read_failed")
		}
		plan = string(content)
	}
	data, _ := json.Marshal(map[string]string{"status": "awaiting_confirmation", "plan": plan})
	result := loop.ToolResult{Output: string(data)}
	if d.spec.Mode == "planning" {
		result.Pause = map[string]any{"name": "builtin:ExitPlanMode", "arguments": args, "tool_call_id": callID}
	}
	return result
}

func (d *Dispatcher) planPath() string {
	root := d.spec.WorkspaceRoot
	if root == "" {
		root = d.cwd()
	}
	return d.resolvePath(path.Join(root, "PLAN.yaml"))
}

func (d *Dispatcher) ReadPlan(ctx context.Context) ([]byte, error) {
	planPath := d.planPath()
	info, err := d.execution.Stat(ctx, planPath)
	if err != nil {
		return nil, err
	}
	if !info.Exists {
		return nil, os.ErrNotExist
	}
	return d.execution.ReadFile(ctx, planPath, 20<<20)
}

func (d *Dispatcher) WritePlan(ctx context.Context, content []byte) error {
	return d.execution.WriteFile(ctx, d.planPath(), content)
}

// PlanMutex also guards foreground Write/Edit of this session's PLAN.yaml.
func (d *Dispatcher) PlanMutex() *sync.Mutex {
	if d.sharedPlanMu != nil {
		return d.sharedPlanMu
	}
	return &d.planMu
}

func updatePlan(mode string, args map[string]any) loop.ToolResult {
	if mode == "planning" {
		return builtinError("update_plan 是执行期任务清单工具，规划模式不可用", "tool_error")
	}
	if len(args) != 1 {
		keys := make([]string, 0)
		for key := range args {
			if key != "plan" {
				keys = append(keys, key)
			}
		}
		sort.Strings(keys)
		if len(keys) > 0 {
			return builtinError("不支持的参数: "+strings.Join(keys, ", "), "tool_error")
		}
	}
	plan, ok := args["plan"].([]any)
	if !ok {
		return builtinError("plan 必须是数组", "tool_error")
	}
	active := 0
	for index, raw := range plan {
		item, ok := raw.(map[string]any)
		if !ok {
			return builtinError(fmt.Sprintf("第 %d 个步骤格式不正确", index+1), "tool_error")
		}
		unknown := make([]string, 0)
		for key := range item {
			if key != "step" && key != "status" {
				unknown = append(unknown, key)
			}
		}
		if len(unknown) > 0 {
			sort.Strings(unknown)
			return builtinError(fmt.Sprintf("第 %d 个步骤包含不支持的字段: %s", index+1, strings.Join(unknown, ", ")), "tool_error")
		}
		step, _ := item["step"].(string)
		if strings.TrimSpace(step) == "" {
			return builtinError(fmt.Sprintf("第 %d 个步骤缺少步骤文本", index+1), "tool_error")
		}
		status, _ := item["status"].(string)
		if status != "pending" && status != "in_progress" && status != "completed" {
			return builtinError(fmt.Sprintf("第 %d 个步骤的 status 必须是 pending、in_progress 或 completed", index+1), "tool_error")
		}
		if status == "in_progress" {
			active++
		}
	}
	if active > 1 {
		return builtinError("同一时间最多只能有一个步骤处于 in_progress 状态", "tool_error")
	}
	return loop.ToolResult{Output: "Plan updated"}
}
