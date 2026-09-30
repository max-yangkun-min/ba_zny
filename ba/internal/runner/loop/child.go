package loop

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

// A child is one parent tool call. Its records use the parent's ordered writer,
// so the parent cannot reach a paired step boundary before the child returns.
// The frozen loop spec remains in the log when a child waits for input.
type childSpec struct {
	SessionID       string             `json:"session_id"`
	UserID          string             `json:"user_id"`
	Description     string             `json:"description"`
	Prompt          string             `json:"prompt"`
	SystemPrompt    string             `json:"system_prompt"`
	Tools           []json.RawMessage  `json:"tools"`
	ToolNames       map[string]string  `json:"tool_names"`
	Provider        serverapi.Provider `json:"provider"`
	ParentTip       string             `json:"parent_tip"`
	ParentCallID    string             `json:"parent_tool_call_id"`
	ParentSummary   string             `json:"parent_summary"`
	MaxTurns        int                `json:"max_turns"`
	ChildRunID      string             `json:"child_run_id"`
	StartedAt       time.Time          `json:"started_at"`
	SkillID         string             `json:"skill_id,omitempty"`
	ContextMessages []json.RawMessage  `json:"context_messages,omitempty"`
	ContextRecords  []json.RawMessage  `json:"context_records,omitempty"`
}

type childSpecProvider interface {
	GetChildSpec(context.Context, serverapi.Lookup, string, string, string) (serverapi.ChildSpec, error)
}

func (e *Engine) runChild(ctx context.Context, handle *runner.RunHandle, tool Tool, spec serverapi.RunSpec, credential serverapi.Credential, runID, parentTip string, parentMessages []any, callID string, args map[string]any) ToolResult {
	description, _ := args["description"].(string)
	prompt, _ := args["prompt"].(string)
	description, prompt = strings.TrimSpace(description), strings.TrimSpace(prompt)
	if description == "" || prompt == "" {
		return ToolResult{Output: "description 和 prompt 参数必填", IsError: true}
	}
	loopName := "agent:" + strings.TrimPrefix(newID(""), ":")[:8]
	if unattended, _ := args["_workflow"].(bool); unattended {
		loopName = "workflow:" + strings.TrimPrefix(newID(""), ":")[:8]
	}
	provider, ok := e.Server.(childSpecProvider)
	if !ok {
		return ToolResult{Output: "子智能体配置暂不可用", IsError: true}
	}
	skillID, _ := args["skill_id"].(string)
	resolved, err := provider.GetChildSpec(ctx, serverapi.Lookup{SessionID: spec.SessionID, UserID: spec.UserID}, loopName, prompt, skillID)
	if err != nil || resolved.SystemPrompt == "" {
		if status, ok := err.(*serverapi.StatusError); ok && status.Code == 404 && skillID != "" {
			return ToolResult{Output: fmt.Sprintf("skill '%s' is not available in this solution", skillID), IsError: true}
		}
		return ToolResult{Output: "子智能体配置暂不可用", IsError: true}
	}
	childTools, childNames := resolved.Tools, resolved.ToolNames
	childRunID := newID("child")
	startedAt := time.Now().UTC()
	frozen := childSpec{SessionID: spec.SessionID, UserID: spec.UserID, Description: description, Prompt: prompt, SystemPrompt: resolved.SystemPrompt,
		Tools: childTools, ToolNames: childNames, Provider: spec.Provider, ParentTip: parentTip, ParentCallID: callID,
		ParentSummary: parentHistorySummary(parentMessages), MaxTurns: spec.MaxTurns,
		ChildRunID: childRunID, StartedAt: startedAt, SkillID: skillID,
		ContextMessages: resolved.ContextMessages, ContextRecords: resolved.ContextRecords}
	if frozen.MaxTurns < 1 {
		frozen.MaxTurns = 300
	}
	if requested, ok := args["max_turns"].(int); ok && requested > 0 {
		if requested > 300 {
			requested = 300
		}
		frozen.MaxTurns = requested
	}
	encoded, err := json.Marshal(frozen)
	if err != nil {
		return ToolResult{Interrupted: true}
	}
	start, err := sessions.LoopEntry("loop_started", sessions.LoopBoundary{RunID: runID, LoopName: loopName, ParentLoopName: "root", Spec: encoded})
	if err != nil {
		return ToolResult{Interrupted: true}
	}
	if _, err = handle.Append(ctx, start); err != nil {
		return ToolResult{Interrupted: true}
	}
	childTip := parentTip
	for _, raw := range frozen.ContextRecords {
		var record sessions.Entry
		if json.Unmarshal(raw, &record) != nil || record.Kind != "context" {
			return ToolResult{Interrupted: true}
		}
		record.ID, record.ParentID = newID("ctx"), childTip
		record.LoopName = loopName
		record.Timestamp = time.Now().UTC().Format(time.RFC3339Nano)
		written, err := handle.Append(ctx, record)
		if err != nil {
			return ToolResult{Interrupted: true}
		}
		childTip = written.ID
	}
	e.publishChildEvent(ctx, spec.SessionID, "agent:start", map[string]any{
		"loop_name": loopName, "skill_id": skillID, "description": description,
		"prompt": prompt, "parent_fork_tool_call_id": callID,
		"started_at": startedAt.Format(time.RFC3339Nano), "run_id": childRunID,
	})
	messages := childInitialMessages(frozen)
	result := e.continueChild(ctx, handle, tool, frozen, credential, runID, loopName, childTip, messages, 0)
	e.finishChild(ctx, handle, spec.SessionID, loopName, childRunID, callID, description, skillID, startedAt, result)
	return result
}

func (e *Engine) publishChildEvent(ctx context.Context, sid, kind string, payload map[string]any) {
	encoded, _ := json.Marshal(payload)
	_ = e.Redis.Publish(ctx, runner.Event{SessionID: sid, Kind: kind, Payload: encoded})
}

func (e *Engine) finishChild(ctx context.Context, handle *runner.RunHandle, sid, loopName, childRunID,
	parentCallID, description, skillID string, startedAt time.Time, result ToolResult) {
	finishCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	status := "completed"
	if result.Pause != nil {
		status = "paused"
	} else if result.Interrupted || ctx.Err() != nil {
		status = "cancelled"
	} else if result.IsError {
		status = "failed"
	}
	duration := time.Since(startedAt).Milliseconds()
	if duration < 0 {
		duration = 0
	}
	data, _ := json.Marshal(map[string]any{
		"run_id": childRunID, "node_id": childNodeID(), "scope": "subagent",
		"start_reason": "", "anchor_entry_id": childAnchor(handle, loopName),
		"parent_fork_tool_call_id": parentCallID,
		"started_at":               startedAt.Format(time.RFC3339Nano), "duration_ms": duration, "status": status,
	})
	_, _ = handle.Append(finishCtx, sessions.Entry{Kind: "run_timing", LoopName: loopName,
		Extra: map[string]json.RawMessage{"data": data}})
	e.publishChildEvent(finishCtx, sid, "agent:end", map[string]any{
		"loop_name": loopName, "run_id": childRunID, "skill_id": skillID, "description": description,
		"parent_fork_tool_call_id": parentCallID, "ok": !result.IsError,
		"error": func() any {
			if result.IsError {
				return result.Output
			}
			return nil
		}(),
		"run_started_at": startedAt.Format(time.RFC3339Nano), "run_duration_ms": duration,
		"run_status": status,
	})
}

func childNodeID() string {
	if id := strings.TrimSpace(os.Getenv("BLADE_AGENT_HOST_ID")); id != "" {
		return id
	}
	id, _ := os.Hostname()
	return id
}

func childAnchor(handle *runner.RunHandle, loopName string) string {
	entries, err := handle.Entries()
	if err == nil {
		for _, entry := range entries {
			if entry.LoopName == loopName && entry.Kind == "message" {
				return entry.ID
			}
		}
	}
	return ""
}

func childInitialMessages(frozen childSpec) []any {
	content := "# 你的任务\n\n" + frozen.Prompt
	if frozen.ParentSummary != "" {
		content = frozen.ParentSummary + "\n\n---\n\n" + content
	}
	messages := make([]any, 0, len(frozen.ContextMessages)+1)
	for _, raw := range frozen.ContextMessages {
		var message map[string]any
		if json.Unmarshal(raw, &message) == nil && message["role"] != nil {
			messages = append(messages, message)
		}
	}
	return append(messages, map[string]any{"role": "user", "content": content})
}

func (e *Engine) continueChild(ctx context.Context, handle *runner.RunHandle, tool Tool, frozen childSpec,
	credential serverapi.Credential, runID, loopName, branchTip string, messages []any, startTurn int) (final ToolResult) {
	callID, description := frozen.ParentCallID, frozen.Description
	childTools := frozen.Tools
	paused := false
	defer func() {
		if paused {
			return
		}
		end, err := sessions.LoopEntry("loop_ended", sessions.LoopBoundary{RunID: runID, LoopName: loopName, ParentLoopName: "root"})
		if err != nil {
			final = ToolResult{Interrupted: true}
			return
		}
		end.Extra["result"], _ = json.Marshal(final.Output)
		end.Extra["is_error"], _ = json.Marshal(final.IsError)
		if _, err := handle.Append(ctx, end); err != nil {
			final = ToolResult{Interrupted: true}
		}
	}()

	lastOutput := ""
	for _, item := range messages {
		if message, ok := item.(map[string]any); ok && message["role"] == "assistant" {
			if content, ok := message["content"].(string); ok && strings.TrimSpace(content) != "" {
				lastOutput = content
			}
		}
	}
	imageCache := map[string]string{}
	for turn := startTurn; turn < frozen.MaxTurns; turn++ {
		conversation, err := prepareConversation(frozen.SystemPrompt, messages, frozen.Provider,
			e.Workspace, frozen.SessionID, imageCache)
		if err != nil {
			return ToolResult{Output: "子智能体消息准备失败", IsError: true}
		}
		tools := decodeModelTools(childTools)
		answer, err := e.Model.Complete(ctx, llm.Request{URL: credential.LLMAPIBase, APIKey: credential.LLMAPIKey,
			Model: frozen.Provider.Model, Messages: conversation, Tools: tools, Headers: credential.LLMHeaders,
			ExtraBody: credential.LLMExtraBody, MaxTokens: frozen.Provider.MaxTokens, Temperature: frozen.Provider.Temperature,
			TopP: frozen.Provider.TopP, ThinkingParams: frozen.Provider.ThinkingParams}, nil)
		if err != nil {
			return ToolResult{Output: "子智能体请求失败", IsError: true}
		}
		assistant := map[string]any{"role": answer.Role, "content": answer.Content, "tool_calls": answer.ToolCalls,
			"_reasoning": answer.Reasoning, "_parent_fork_tool_call_id": callID}
		written, err := appendLoopMessage(ctx, handle, loopName, branchTip, assistant)
		if err != nil {
			return ToolResult{Interrupted: true}
		}
		branchTip = written.ID
		messages = append(messages, modelMessage(assistant))
		if strings.TrimSpace(answer.Content) != "" {
			lastOutput = answer.Content
		}
		if len(answer.ToolCalls) == 0 {
			return ToolResult{Output: answer.Content, Metadata: map[string]any{"child_loop_name": loopName}}
		}
		for _, call := range answer.ToolCalls {
			var arguments map[string]any
			if json.Unmarshal([]byte(call.Function.Arguments), &arguments) != nil {
				arguments = map[string]any{}
			}
			name := frozen.ToolNames[call.Function.Name]
			var result ToolResult
			if name == "" {
				result = ToolResult{Output: fmt.Sprintf("Tool '%s' is not registered", call.Function.Name), IsError: true}
			} else if strings.HasPrefix(loopName, "workflow:") && name == "builtin:AskUserQuestion" {
				result = ToolResult{Output: "工作流步骤不能向用户提问", IsError: true}
			} else {
				result = tool.Call(ctx, loopName, name, call.ID, arguments)
			}
			if name == "builtin:BgBash" && !result.IsError && !result.Interrupted {
				e.publishBackgroundStarted(ctx, frozen.SessionID, loopName, arguments, result)
			}
			if result.Interrupted {
				return result
			}
			if result.Pause != nil {
				pause := make(map[string]any, len(result.Pause)+2)
				for key, value := range result.Pause {
					pause[key] = value
				}
				pause["parent_fork_tool_call_id"] = callID
				pause["source_loop"] = map[string]any{"name": loopName, "description": description}
				payload := map[string]any{"child_loop_name": loopName,
					"child_pause_tool_call_id": call.ID, "parent_fork_tool_call_id": callID,
					"source_loop": pause["source_loop"], "pause_tool_data": pause}
				raw, _ := json.Marshal(payload)
				entry := sessions.Entry{Kind: "child_pause", LoopName: "root", Extra: map[string]json.RawMessage{"data": raw}}
				if _, err := handle.Append(ctx, entry); err != nil {
					return ToolResult{Interrupted: true}
				}
				e.publishChildEvent(ctx, frozen.SessionID, "loop:child_pause", map[string]any{
					"loop_name": loopName, "child_loop_name": loopName,
					"child_pause_tool_call_id": call.ID, "parent_loop_name": "root",
					"parent_fork_tool_call_id": callID, "description": description,
					"pause_tool_data": pause,
				})
				paused = true
				return ToolResult{Pause: pause}
			}
			for _, record := range result.AppendRecords {
				if record.ID == "" {
					record.ID = newID("record")
				}
				if record.ParentID == "" {
					record.ParentID = branchTip
				}
				if record.LoopName == "" {
					record.LoopName = loopName
				}
				written, err := handle.Append(ctx, record)
				if err != nil {
					return ToolResult{Interrupted: true}
				}
				branchTip = written.ID
			}
			var content any = result.Output
			if len(result.ExtraContent) > 0 {
				content = append([]any{map[string]any{"type": "text", "text": result.Output}}, result.ExtraContent...)
			}
			message := map[string]any{"role": "tool", "tool_call_id": call.ID, "name": name, "content": content,
				"_error": result.IsError, "_parent_fork_tool_call_id": callID}
			entry, err := appendLoopMessage(ctx, handle, loopName, branchTip, message)
			if err != nil {
				return ToolResult{Interrupted: true}
			}
			branchTip = entry.ID
			messages = append(messages, modelMessage(message))
		}
	}
	summary := childMaxTurnsSummary(messages, frozen.ToolNames, frozen.MaxTurns, lastOutput)
	if _, err := appendLoopMessage(ctx, handle, loopName, branchTip,
		map[string]any{"role": "assistant", "content": summary, "_parent_fork_tool_call_id": callID}); err != nil {
		return ToolResult{Interrupted: true}
	}
	return ToolResult{Output: summary, Metadata: map[string]any{"finish_reason": "max_turns", "child_loop_name": loopName}}
}

func childMaxTurnsSummary(messages []any, toolNames map[string]string, maxTurns int, lastOutput string) string {
	var calls []string
	for _, item := range messages {
		message, ok := item.(map[string]any)
		if !ok || message["role"] != "assistant" {
			continue
		}
		for _, call := range decodeToolCalls(message["tool_calls"]) {
			name := toolNames[call.Function.Name]
			if name == "" {
				name = call.Function.Name
			}
			calls = append(calls, name)
		}
	}
	lines := []string{
		fmt.Sprintf("⚠️ 因达到 %d 轮执行上限，智能体被中断。", maxTurns),
		fmt.Sprintf("共记录 %d 次工具调用。", len(calls)),
	}
	if strings.TrimSpace(lastOutput) != "" {
		lines = append(lines, "最后输出预览:", "  "+childSummaryText(lastOutput, 500))
	}
	lines = append(lines, "工具调用记录:")
	for i, name := range calls {
		lines = append(lines, fmt.Sprintf("%d. %s", i+1, childSummaryText(name, 80)))
	}
	return strings.Join(lines, "\n")
}

func decodeToolCalls(value any) []llm.ToolCall {
	encoded, err := json.Marshal(value)
	if err != nil {
		return nil
	}
	var calls []llm.ToolCall
	_ = json.Unmarshal(encoded, &calls)
	return calls
}

func childSummaryText(value string, limit int) string {
	value = strings.Join(strings.Fields(value), " ")
	value = strings.NewReplacer("`", "'", "|", "¦", "<", "＜", ">", "＞", "*", "＊", "[", "［", "]", "］").Replace(value)
	runes := []rune(value)
	if len(runes) > limit {
		return strings.TrimSpace(string(runes[:limit-3])) + "..."
	}
	return value
}

func appendLoopMessage(ctx context.Context, handle *runner.RunHandle, loopName, parent string, message any) (sessions.Entry, error) {
	raw, err := json.Marshal(message)
	if err != nil {
		return sessions.Entry{}, err
	}
	return handle.Append(ctx, sessions.Entry{Kind: "message", ID: newID("msg"), ParentID: parent,
		LoopName: loopName, Timestamp: time.Now().UTC().Format(time.RFC3339Nano), Message: raw})
}
