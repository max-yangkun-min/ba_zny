// Package hooks runs installed command hooks inside the session environment.
package hooks

import (
	"context"
	"encoding/json"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

type Executor interface {
	ExecuteHook(context.Context, string, string, time.Duration) (int, string, error)
}

type Event struct {
	Name       string         `json:"event_name"`
	SessionID  string         `json:"session_id"`
	ToolName   string         `json:"tool_name"`
	ToolInput  map[string]any `json:"tool_input"`
	ToolResult string         `json:"tool_result"`
	LastText   string         `json:"last_text"`
	Message    string         `json:"message"`
}

type Result struct {
	Decision   string
	Reason     string
	ToolInput  map[string]any
	ToolResult *string
}

type entry struct {
	Type    string  `json:"type"`
	Command string  `json:"command"`
	Timeout float64 `json:"timeout"`
}

type rule struct {
	Matcher string  `json:"matcher"`
	Hooks   []entry `json:"hooks"`
}

type config struct {
	Hooks map[string][]rule `json:"hooks"`
}

type Runner struct {
	rules map[string][]rule
	exec  Executor
}

func New(configs []json.RawMessage, exec Executor) *Runner {
	r := &Runner{rules: make(map[string][]rule), exec: exec}
	if exec == nil {
		return r
	}
	for _, raw := range configs {
		var value config
		if json.Unmarshal(raw, &value) != nil {
			continue
		}
		for event, rules := range value.Hooks {
			r.rules[event] = append(r.rules[event], rules...)
		}
	}
	return r
}

func (r *Runner) Run(ctx context.Context, event Event) Result {
	merged := Result{Decision: "allow"}
	if r == nil || r.exec == nil {
		return merged
	}
	target := ""
	if event.Name == "PreToolUse" || event.Name == "PostToolUse" || event.Name == "SkillStart" || event.Name == "SkillEnd" {
		target = event.ToolName
	}
	deadline := time.Now().Add(300 * time.Second)
	for _, rule := range r.rules[event.Name] {
		if !matches(rule.Matcher, target) {
			continue
		}
		for _, item := range rule.Hooks {
			if item.Type != "" && item.Type != "command" {
				continue
			}
			remaining := time.Until(deadline)
			if remaining <= 0 {
				return merged
			}
			timeout := time.Duration(item.Timeout * float64(time.Second))
			if timeout <= 0 || timeout > 300*time.Second {
				timeout = 60 * time.Second
			}
			if timeout > remaining {
				timeout = remaining
			}
			payload := boundedPayload(event)
			callCtx, cancel := context.WithTimeout(ctx, timeout)
			code, output, err := r.exec.ExecuteHook(callCtx, item.Command, payload, timeout)
			cancel()
			if err != nil {
				continue // Hook infrastructure fails open, as in the Python runner.
			}
			output = strings.TrimSpace(output)
			if code == 2 {
				merged.Decision = "deny"
				merged.Reason = output
				if merged.Reason == "" {
					merged.Reason = "Denied by hook"
				}
			}
			var change struct {
				ToolInput  map[string]any `json:"tool_input"`
				ToolResult *string        `json:"tool_result"`
			}
			if code != 2 && json.Unmarshal([]byte(output), &change) == nil {
				if change.ToolInput != nil {
					merged.ToolInput = change.ToolInput
					event.ToolInput = change.ToolInput
				}
				if change.ToolResult != nil {
					merged.ToolResult = change.ToolResult
					event.ToolResult = *change.ToolResult
				}
			}
		}
	}
	return merged
}

func matches(pattern, target string) bool {
	if pattern == "" {
		return true
	}
	re, err := regexp.Compile(pattern)
	if err != nil {
		return strings.Contains(target, pattern)
	}
	return re.MatchString(target)
}

func boundedPayload(event Event) string {
	encode := func() string { raw, _ := json.Marshal(event); return string(raw) }
	value := encode()
	if len(value) <= 96*1024 {
		return value
	}
	for budget := 24 * 1024; budget >= 1024; budget /= 2 {
		event.ToolResult = clip(event.ToolResult, budget)
		event.LastText = clip(event.LastText, budget)
		event.Message = clip(event.Message, budget)
		if event.ToolInput != nil {
			raw, _ := json.Marshal(event.ToolInput)
			event.ToolInput = map[string]any{"truncated": clip(string(raw), budget)}
		}
		value = encode()
		if len(value) <= 96*1024 {
			return value
		}
	}
	event.ToolInput, event.ToolResult, event.LastText, event.Message = nil, "", "", ""
	return encode()
}

func clip(value string, budget int) string {
	if len(value) <= budget {
		return value
	}
	text := value[:budget]
	for !utf8.ValidString(text) && len(text) > 0 {
		text = text[:len(text)-1]
	}
	return text + "…(truncated)"
}
