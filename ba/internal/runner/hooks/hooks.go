package hooks

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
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

var ErrNotApplicable = errors.New("hook is not applicable")

type Result struct {
	Err        error
	Canceled   bool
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

// ChatStartDigest fingerprints the commands in execution order.
func (r *Runner) ChatStartDigest() string {
	var rules []rule
	for _, rule := range r.rules["ChatStart"] {
		if !matches(rule.Matcher, "") {
			continue
		}
		effective := rule
		effective.Hooks = nil
		for _, command := range rule.Hooks {
			if command.Type == "" || command.Type == "command" {
				command.Type = "command"
				effective.Hooks = append(effective.Hooks, command)
			}
		}
		if len(effective.Hooks) > 0 {
			rules = append(rules, effective)
		}
	}
	if len(rules) == 0 {
		return ""
	}
	raw, _ := json.Marshal(rules)
	return fmt.Sprintf("%x", sha256.Sum256(raw))
}

func (r *Runner) Run(ctx context.Context, event Event) Result {
	return r.run(ctx, event, time.Now().Add(300*time.Second))
}

func (r *Runner) run(ctx context.Context, event Event, deadline time.Time) Result {
	merged := Result{Decision: "allow"}
	if r == nil {
		return merged
	}
	target := ""
	if event.Name == "PreToolUse" || event.Name == "PostToolUse" || event.Name == "SkillStart" || event.Name == "SkillEnd" {
		target = event.ToolName
	}
	for _, rule := range r.rules[event.Name] {
		if !matches(rule.Matcher, target) {
			continue
		}
		for _, item := range rule.Hooks {
			if item.Type != "" && item.Type != "command" {
				continue
			}
			if ctx.Err() != nil {
				merged.Canceled = true
				return merged
			}
			remaining := time.Until(deadline)
			if remaining <= 0 {
				if merged.Decision != "deny" {
					merged.Err = errors.New("钩子执行超过本轮时间上限")
				}
				return merged
			}
			timeout := time.Duration(item.Timeout * float64(time.Second))
			if item.Timeout > 300 {
				timeout = 300 * time.Second
			} else if timeout <= 0 {
				timeout = 60 * time.Second
			}
			if timeout > remaining {
				timeout = remaining
			}
			if r.exec == nil {
				if merged.Decision != "deny" {
					merged.Err = errors.New("会话没有可执行钩子的沙盒运行时")
				}
				return merged
			}
			payload := boundedPayload(event)
			callCtx, cancel := context.WithTimeout(ctx, timeout)
			code, output, err := r.exec.ExecuteHook(callCtx, item.Command, payload, timeout)
			expired := callCtx.Err()
			cancel()
			if ctx.Err() != nil {
				merged.Canceled = true
				return merged
			}
			if errors.Is(err, ErrNotApplicable) {
				continue
			}
			if err != nil || expired != nil || (code != 0 && code != 2) {
				if merged.Decision != "deny" {
					merged.Err = fmt.Errorf("钩子执行失败（退出码 %d）", code)
					if errors.Is(err, context.DeadlineExceeded) || errors.Is(expired, context.DeadlineExceeded) {
						merged.Err = errors.New("钩子执行超时")
					}
				}
				return merged
			}
			output = strings.TrimSpace(output)
			if code == 2 {
				merged.Decision = "deny"
				merged.Reason = output
				if merged.Reason == "" {
					merged.Reason = "Denied by hook"
				}
				continue
			}
			var change struct {
				ToolInput  map[string]any `json:"tool_input"`
				ToolResult *string        `json:"tool_result"`
			}
			if json.Unmarshal([]byte(output), &change) == nil {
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
