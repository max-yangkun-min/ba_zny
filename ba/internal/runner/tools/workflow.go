package tools

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

var workflowStep = regexp.MustCompile(`^步骤 (\S+?):(.*)$`)
var workflowParallel = regexp.MustCompile(`\(并行 \d+ 分支\)$`)

// ExecuteWorkflow runs the immutable snapshot in the session's sandbox. The
// caller owns the session writer and handles agent callbacks while it runs.
func (d *Dispatcher) ExecuteWorkflow(ctx context.Context, run serverapi.WorkflowRun, name string, emit func(map[string]any)) loop.ToolResult {
	if d.spec.RuntimeType != "sandbox" {
		return toolError("工作流暂不支持在本地电脑(daemon)会话里运行")
	}
	var tail string
	var lineBuffer string
	var lines []string
	lineBytes, emitted := 0, 0
	consume := func(line string) {
		if !strings.HasPrefix(line, "[workflow] ") || emitted >= 2000 || lineBytes > 16*1024 {
			return
		}
		body := strings.TrimPrefix(line, "[workflow] ")
		payload := map[string]any{"event": "log", "text": body}
		field := body
		if match := workflowStep.FindStringSubmatch(body); match != nil {
			desc, kind := match[2], "step"
			switch {
			case strings.HasSuffix(desc, "(子智能体)"):
				kind, desc = "agent", strings.TrimSuffix(desc, "(子智能体)")
			case strings.HasSuffix(desc, "(条件判断)"):
				kind, desc = "choice", strings.TrimSuffix(desc, "(条件判断)")
			case workflowParallel.MatchString(desc):
				kind, desc = "parallel", workflowParallel.ReplaceAllString(desc, "")
			}
			field = desc
			payload = map[string]any{"event": "step", "step_id": truncateRunes(match[1], 200), "desc": truncateRunes(strings.TrimRight(desc, " "), 4096), "kind": kind}
		} else {
			payload["text"] = truncateRunes(body, 4096)
		}
		over := len([]rune(field)) - 4096
		if over > 0 {
			line = truncateRunes(line, len([]rune(line))-over)
		}
		lines = append(lines, line)
		lineBytes += len([]rune(line)) + 1
		emitted++
		emit(payload)
	}
	result, err := d.execution.Execute(ctx, execution.Command{Text: run.Command, CWD: d.spec.CWD,
		Env: run.Env, Timeout: time.Hour}, func(chunk []byte) {
		text := string(chunk)
		tail += text
		if chars := []rune(tail); len(chars) > 16384 {
			tail = string(chars[len(chars)-16384:])
		}
		lineBuffer += text
		for {
			index := strings.IndexByte(lineBuffer, '\n')
			if index < 0 {
				break
			}
			consume(lineBuffer[:index])
			lineBuffer = lineBuffer[index+1:]
		}
		if len([]rune(lineBuffer)) > 16*1024 {
			lineBuffer = ""
		}
	})
	if err != nil && (errors.Is(err, execution.ErrStopUnconfirmed) || errors.Is(err, execution.ErrDisconnected)) {
		return loop.ToolResult{Interrupted: true}
	}
	if err == nil && tail == "" {
		tail = result.Output
	}
	if lineBuffer != "" {
		consume(lineBuffer)
	}
	if err != nil {
		seen := ""
		if len(lines) > 0 {
			seen = strings.Join(lines, "\n") + "\n"
		}
		return toolError(fmt.Sprintf("%s工作流「%s」执行异常: %v", seen, name, err))
	}
	tail = strings.TrimSpace(tail)
	if chars := []rune(tail); len(chars) > 4000 {
		tail = string(chars[len(chars)-4000:])
	}
	var ordinary []string
	for _, line := range strings.Split(tail, "\n") {
		if !strings.HasPrefix(line, "[workflow] ") {
			ordinary = append(ordinary, line)
		}
	}
	body := strings.Join(lines, "\n")
	if extra := strings.TrimSpace(strings.Join(ordinary, "\n")); extra != "" {
		if body != "" {
			body += "\n"
		}
		body += extra
	}
	if result.ExitCode == nil || *result.ExitCode != 0 || result.TimedOut {
		code := -1
		if result.ExitCode != nil {
			code = *result.ExitCode
		}
		return loop.ToolResult{Output: fmt.Sprintf("工作流「%s」失败 (exit %d)。\n%s", name, code, body), IsError: true}
	}
	note := ""
	if len(run.Unprovided) > 0 {
		note = "提示: 本次未提供参数 " + strings.Join(run.Unprovided, "、") +
			",已按默认/空值执行,结果有效。仅当用户确实提出过对应要求而没传入时,才带上 inputs 重新调用;否则不要重跑。\n"
	}
	return loop.ToolResult{Output: fmt.Sprintf("工作流「%s」已完成。\n%s%s", name, note, body),
		Metadata: map[string]any{"workflow_run_id": run.RunID}}
}

func truncateRunes(value string, limit int) string {
	runes := []rune(value)
	if len(runes) > limit {
		return string(runes[:limit])
	}
	return value
}
