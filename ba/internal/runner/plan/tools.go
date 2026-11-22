package plan

import (
	"encoding/json"
	"slices"
)

const SetTool = "builtin:plan_set"
const MarkTool = "builtin:plan_mark"

func UnavailableMessage(mode string) string {
	if mode == "planning" {
		return "当前处于规划模式，只能使用会话允许的只读工具、AskUserQuestion 和 plan_set。"
	}
	return "当前模式未提供此工具"
}

func AllowsTool(mode, name string) bool {
	switch name {
	case "builtin:ExitPlanMode", "builtin:update_plan", "ExitPlanMode", "update_plan":
		return false
	}
	if mode != "planning" {
		return true
	}
	switch name {
	case "file_ops:Read", "file_ops:Ls", "file_ops:Grep", "skill:ReadSkill", "builtin:Read", "builtin:Ls", "builtin:Grep", "builtin:AskUserQuestion", SetTool:
		return true
	default:
		return false
	}
}

const agentSchema = `{"type":"object","required":["agent"],"properties":{"agent":{"type":"string"},"execution_id":{"type":"string"},"request_id":{"type":"string"}}}`
const statusSchema = `{"type":"string","enum":["pending","running","done","failed","skipped"]}`
const noteSchema = `{"type":"string","maxLength":200}`

var setSchema = json.RawMessage(`{"type":"function","function":{"name":"plan_set","description":"Create or edit a plan for a multi-step task. In planning mode, save the draft and ask the user to use the approval button when ready. Set replace when starting a different task.","parameters":{"type":"object","required":["title","nodes"],"properties":{"title":{"type":"string"},"replace":{"type":"boolean"},"nodes":{"type":"array","minItems":1,"maxItems":40,"items":{"type":"object","required":["id","label"],"properties":{"id":{"type":"string"},"label":{"type":"string"},"parent_id":{"type":"string"},"depends_on":{"type":"array","items":{"type":"string"}},"status":` + statusSchema + `,"note":` + noteSchema + `,"agent_ref":` + agentSchema + `}}}}}}}`)

var markSchema = json.RawMessage(`{"type":"function","function":{"name":"plan_mark","description":"Update leaf steps of the current executing plan. For an agent completion, pass the execution or request ID from the notification.","parameters":{"type":"object","required":["plan_id","updates"],"properties":{"plan_id":{"type":"string"},"updates":{"type":"array","minItems":1,"items":{"type":"object","required":["id"],"properties":{"id":{"type":"string"},"status":` + statusSchema + `,"note":` + noteSchema + `,"agent_ref":` + agentSchema + `,"expected_execution_id":{"type":"string"},"expected_request_id":{"type":"string"}}}}}}}}`)

func FilterTools(mode string, tools []json.RawMessage, names map[string]string) ([]json.RawMessage, map[string]string) {
	filtered := make([]json.RawMessage, 0, len(tools)+2)
	allowed := make(map[string]string, len(names)+2)
	for alias, name := range names {
		if AllowsTool(mode, name) && alias != "plan_set" && alias != "plan_mark" {
			allowed[alias] = name
		}
	}
	for _, tool := range tools {
		var definition struct {
			Function struct{ Name string } `json:"function"`
		}
		if json.Unmarshal(tool, &definition) == nil && definition.Function.Name != "plan_set" && definition.Function.Name != "plan_mark" {
			if name, exists := names[definition.Function.Name]; (exists && AllowsTool(mode, name)) || (!exists && mode != "planning" && AllowsTool(mode, definition.Function.Name)) {
				filtered = append(filtered, tool)
			}
		}
	}
	return filtered, allowed
}

func IsToolDisabled(disabled []string, name string) bool {
	alias := name
	if name == SetTool {
		alias = "plan_set"
	} else if name == MarkTool {
		alias = "plan_mark"
	}
	return slices.Contains(disabled, name) || slices.Contains(disabled, alias)
}

func InstallTools(tools []json.RawMessage, names map[string]string, disabled []string) ([]json.RawMessage, map[string]string) {
	filtered, allowed := FilterTools("executing", tools, names)
	if !IsToolDisabled(disabled, SetTool) {
		filtered = append(filtered, setSchema)
		allowed["plan_set"] = SetTool
	}
	if !IsToolDisabled(disabled, MarkTool) {
		filtered = append(filtered, markSchema)
		allowed["plan_mark"] = MarkTool
	}
	return filtered, allowed
}
