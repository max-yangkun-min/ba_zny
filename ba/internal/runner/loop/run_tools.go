package loop

import (
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
)

func (r *runState) runToolBatch(answer llm.Message, argumentFailures map[string]ToolResult) (pause, terminal map[string]any, finished bool, err error) {
	e := r.e

	childResults := make(map[string]ToolResult)
	childStarted := make(map[string]time.Time)
	pausedChild := false
	for callIndex, call := range answer.ToolCalls {
		// Only adjacent forks run together. Earlier tool results must be in
		// the history summary supplied to a later fork.
		if pause == nil && terminal == nil && r.spec.ToolNames[call.Function.Name] == "fork:Agent" &&
			(callIndex == 0 || r.spec.ToolNames[answer.ToolCalls[callIndex-1].Function.Name] != "fork:Agent") {
			var children sync.WaitGroup
			var childMu sync.Mutex
			for next := callIndex; next < len(answer.ToolCalls) && r.spec.ToolNames[answer.ToolCalls[next].Function.Name] == "fork:Agent"; next++ {
				childCall := answer.ToolCalls[next]
				if failure, invalid := argumentFailures[childCall.ID]; invalid {
					childMu.Lock()
					childResults[childCall.ID] = failure
					childMu.Unlock()
					continue
				}
				children.Add(1)
				childStarted[childCall.ID] = time.Now()
				workCtx := r.workCtx
				hookRunner := r.hookRunner
				sessionID := r.lookup.SessionID
				spec := r.spec
				credentials := r.credentials
				env := r.env
				handle := r.handle
				runID := r.claim.Request.RunID
				branchTip := r.branchTip
				messages := r.messages
				go func(call llm.ToolCall) {
					defer children.Done()
					var childArgs map[string]any
					if json.Unmarshal([]byte(call.Function.Arguments), &childArgs) != nil {
						childArgs = map[string]any{}
					}
					result, _ := callWithHooks(workCtx, hookRunner, sessionID, "fork:Agent", childArgs,
						func(args map[string]any) ToolResult {
							childTool, openErr := e.NewTools(workCtx, spec, credentials, env)
							if openErr != nil {
								return ToolResult{Output: "子智能体执行环境暂不可用", IsError: true}
							}
							defer childTool.Close()
							return e.runChild(workCtx, handle, childTool, spec, credentials,
								runID, branchTip, messages, call.ID, args)
						})
					childMu.Lock()
					childResults[call.ID] = result
					childMu.Unlock()
				}(childCall)
			}
			children.Wait()
		}
		var args map[string]any
		if json.Unmarshal([]byte(call.Function.Arguments), &args) != nil {
			args = map[string]any{}
		}
		name := r.spec.ToolNames[call.Function.Name]
		displayName := name
		if displayName == "" {
			displayName = call.Function.Name
		}
		r.toolCallLog = append(r.toolCallLog, fmt.Sprintf("%d. %s - %s", len(r.toolCallLog)+1, displayName, clipText(call.Function.Arguments, 80)))
		toolStarted := time.Now()
		if started, ok := childStarted[call.ID]; ok {
			toolStarted = started
		}
		toolCtx, finishTool := e.Tracing.Start(r.workCtx, "tool.start", "tool.end", r.lookup.SessionID, r.claim.Request.RunID,
			map[string]any{"tool_name": displayName, "tool_call_id": call.ID, "argument_keys": argumentKeys(args)})
		var result ToolResult
		if r.workCtx.Err() != nil {
			result = ToolResult{Output: "已停止", IsError: true}
		} else if _, launched := childResults[call.ID]; terminal != nil || (pause != nil && !(name == "fork:Agent" && launched)) {
			message := "已提交最终结果，其余工具未执行"
			if pause != nil {
				message = "正在等待用户回答，其余工具未执行"
			}
			result = ToolResult{Output: message, IsError: true}
		} else if failure, invalid := argumentFailures[call.ID]; invalid {
			result = failure
		} else if name == "" {
			message := fmt.Sprintf("Tool '%s' is not registered. 请先调用加载工具来激活工具，然后再重试。", call.Function.Name)
			payload, _ := json.Marshal(map[string]string{"error": message})
			result = ToolResult{Output: string(payload), IsError: true}
		} else if name == "fork:Agent" {
			result = childResults[call.ID]
		} else if name == "workflow:run" {
			result, args = callWithHooks(toolCtx, r.hookRunner, r.lookup.SessionID, name, args, func(args map[string]any) ToolResult {
				return e.runWorkflow(toolCtx, r.handle, r.tool, r.spec, r.credentials, r.env,
					r.claim.Request.RunID, r.branchTip, r.messages, call.ID, args)
			})
		} else {
			result, args = callTool(toolCtx, r.tool, r.hookRunner, r.lookup.SessionID, "root", name, call.ID, args)
		}
		if name == "builtin:BgBash" && !result.IsError && !result.Interrupted {
			e.publishBackgroundStarted(toolCtx, r.lookup.SessionID, "root", args, result)
		}
		toolStatus := "ok"
		if result.IsError || result.Interrupted {
			toolStatus = "error"
		}
		finishTool(map[string]any{"status": toolStatus, "is_error": result.IsError})
		if result.Pause != nil {
			if pause == nil {
				pause = result.Pause
			}
			if name == "fork:Agent" {
				pausedChild = true
				if callIndex+1 < len(answer.ToolCalls) && r.spec.ToolNames[answer.ToolCalls[callIndex+1].Function.Name] == "fork:Agent" {
					continue
				}
			}
		}
		if pausedChild && (result.Pause != nil || name != "fork:Agent") {
			finished := r.handle
			r.handle = nil
			err := r.endOwned(r.ctx, finished, pausedOutcome(pause))
			if err == nil {
				r.runStatus = "waiting_for_input"
			}
			return pause, terminal, true, err
		}
		if result.Interrupted {
			return pause, terminal, true, errors.New("tool execution state is unknown")
		}
		var commitFailed bool
		r.branchTip, err = commitToolRecords(r.ctx, r.handle, r.tool, e.Server, r.lookup, "root", r.branchTip, &result)
		if err != nil {
			if errors.Is(err, errWorkspaceCommit) {
				result = ToolResult{Output: "工作目录变更未能确认，请检查当前目录后重试", IsError: true}
				commitFailed = true
			} else {
				return pause, terminal, true, err
			}
		}
		var content any = result.Output
		if len(result.ExtraContent) != 0 {
			parts := []any{map[string]any{"type": "text", "text": result.Output}}
			content = append(parts, result.ExtraContent...)
		}
		message := map[string]any{
			"role": "tool", "tool_call_id": call.ID,
			"name": displayName, "content": content,
		}
		if name != "" {
			message["_duration_ms"] = time.Since(toolStarted).Milliseconds()
			message["_started_at"] = toolStarted.UTC().Format("2006-01-02T15:04:05.000000+00:00")
		}
		if result.IsError {
			message["_error"] = true
		}
		if origin, ok := result.Metadata["skill_origin"].(map[string]any); ok {
			message["_skill_origin"] = origin
		}
		attachEvidence(r.workCtx, message, result, "root", r.branchTip)
		applyWorkspaceMetadata(message, result.Metadata)
		presentation := normalizeToolPresentation(message)
		presentation = append(presentation, trustedPluginPresentation(message, result.PluginPresentation)...)
		entry, err := appendMessage(r.ctx, r.handle, r.branchTip, message)
		if err != nil {
			return pause, terminal, true, err
		}
		r.branchTip = entry.ID
		r.branchTip, err = appendToolPresentation(r.ctx, r.handle, "root", r.branchTip, presentation)
		if err != nil {
			return pause, terminal, true, err
		}
		r.messages = append(r.messages, modelMessage(message))
		if result.Metadata["workspace_changed"] == true {
			r.review.schedule(displayName)
		}
		if result.Pause != nil && pause == nil {
			pause = result.Pause
		}
		if result.Terminal != nil && terminal == nil {
			terminal = result.Terminal
		}
		if commitFailed {
			return pause, terminal, true, r.endRun(sessions.RunOutcome{Status: "failed", FinishReason: "workspace_commit_failed"})
		}
		if pausedChild && (callIndex+1 == len(answer.ToolCalls) || r.spec.ToolNames[answer.ToolCalls[callIndex+1].Function.Name] != "fork:Agent") {
			finished := r.handle
			r.handle = nil
			err := r.endOwned(r.ctx, finished, pausedOutcome(pause))
			if err == nil {
				r.runStatus = "waiting_for_input"
			}
			return pause, terminal, true, err
		}
	}
	return pause, terminal, false, nil
}
