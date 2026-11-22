package loop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	contextprojection "github.com/blade-hq/blade-agent/ba/internal/runner/context"
	"github.com/blade-hq/blade-agent/ba/internal/runner/hooks"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type childSpec struct {
	SessionID             string             `json:"session_id"`
	UserID                string             `json:"user_id"`
	Description           string             `json:"description"`
	Prompt                string             `json:"prompt"`
	SystemPrompt          string             `json:"system_prompt"`
	Tools                 []json.RawMessage  `json:"tools"`
	ToolNames             map[string]string  `json:"tool_names"`
	ToolIntentOnly        map[string]bool    `json:"tool_intent_only,omitempty"`
	ModelSelection        string             `json:"model_selection,omitempty"`
	Provider              serverapi.Provider `json:"provider"`
	ParentTip             string             `json:"parent_tip"`
	ParentCallID          string             `json:"parent_tool_call_id"`
	ParentSummary         string             `json:"parent_summary"`
	ParentHistorySnapshot []json.RawMessage  `json:"parent_history_snapshot"`
	MaxTurns              int                `json:"max_turns"`
	ChildRunID            string             `json:"child_run_id"`
	StartedAt             time.Time          `json:"started_at"`
	SkillID               string             `json:"skill_id,omitempty"`
	ContextAtoms          []serverapi.Atom   `json:"context_atoms"`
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
	childInput, _ := json.Marshal(map[string]any{"refs": spec.Refs, "plugin_context": spec.PluginContext})
	resolved, err := provider.GetChildSpec(ctx, serverapi.Lookup{SessionID: spec.SessionID, UserID: spec.UserID, EffectiveMode: spec.Mode, Input: childInput}, loopName, prompt, skillID)
	if err != nil || resolved.SystemPrompt == "" || resolved.ContextLoopName != loopName || resolved.ContextAtoms == nil {
		if status, ok := err.(*serverapi.StatusError); ok && status.Code == 404 && skillID != "" {
			return ToolResult{Output: fmt.Sprintf("skill '%s' is not available in this solution", skillID), IsError: true}
		}
		return ToolResult{Output: "子智能体配置暂不可用", IsError: true}
	}
	childTools, childNames := resolved.Tools, resolved.ToolNames
	childRunID := newID("child")
	startedAt := time.Now().UTC()
	frozen := childSpec{SessionID: spec.SessionID, UserID: spec.UserID, Description: description, Prompt: prompt, SystemPrompt: resolved.SystemPrompt,
		Tools: childTools, ToolNames: childNames, ToolIntentOnly: resolved.ToolIntentOnly, ModelSelection: spec.Model, Provider: spec.Provider, ParentTip: parentTip, ParentCallID: callID,
		ParentSummary: parentHistorySummary(parentMessages), MaxTurns: spec.MaxTurns,
		ParentHistorySnapshot: parentHistorySnapshot(parentMessages),
		ChildRunID:            childRunID, StartedAt: startedAt, SkillID: skillID,
		ContextAtoms: resolved.ContextAtoms}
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
	childTip, contextEntries, err := appendChildContext(ctx, handle, frozen.ContextAtoms, loopName, parentTip, nil)
	if err != nil {
		return ToolResult{Interrupted: true}
	}
	contextMessages, _ := modelChildHistory(contextEntries, loopName)
	messages := append(contextMessages, childInitialPrompt(frozen))
	result := e.continueChild(ctx, handle, tool, frozen, credential, loopName, childTip, messages, 0)
	return e.finishChild(ctx, handle, runID, loopName, frozen, result)
}

func parentHistorySnapshot(messages []any) []json.RawMessage {
	result := make([]json.RawMessage, 0, len(messages))
	for _, value := range repairToolSequences(messages) {
		message, ok := value.(map[string]any)
		if !ok || message["_context"] == true {
			continue
		}
		encoded, err := json.Marshal(message)
		if err == nil {
			result = append(result, encoded)
		}
	}
	return result
}

func (e *Engine) finishChild(ctx context.Context, handle *runner.RunHandle, runID, loopName string,
	frozen childSpec, result ToolResult) ToolResult {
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
	duration := time.Since(frozen.StartedAt).Milliseconds()
	if duration < 0 {
		duration = 0
	}
	if result.Pause == nil {
		end, err := sessions.LoopEntry("loop_ended", sessions.LoopBoundary{RunID: runID, LoopName: loopName, ParentLoopName: "root"})
		if err != nil {
			return ToolResult{Interrupted: true}
		}
		end.Extra["result"], _ = json.Marshal(result.Output)
		end.Extra["is_error"], _ = json.Marshal(result.IsError)
		end.Extra["run_status"], _ = json.Marshal(status)
		end.Extra["child_run_id"], _ = json.Marshal(frozen.ChildRunID)
		end.Extra["description"], _ = json.Marshal(frozen.Description)
		end.Extra["skill_id"], _ = json.Marshal(frozen.SkillID)
		end.Extra["parent_fork_tool_call_id"], _ = json.Marshal(frozen.ParentCallID)
		end.Extra["parent_tip"], _ = json.Marshal(frozen.ParentTip)
		end.Extra["run_started_at"], _ = json.Marshal(frozen.StartedAt.Format(time.RFC3339Nano))
		end.Extra["run_duration_ms"], _ = json.Marshal(duration)
		if result.IsError {
			end.Extra["error"], _ = json.Marshal(result.Output)
		}
		if _, err := handle.Append(finishCtx, end); err != nil {
			return ToolResult{Interrupted: true}
		}
	}
	data, _ := json.Marshal(map[string]any{
		"run_id": frozen.ChildRunID, "node_id": childNodeID(), "scope": "subagent",
		"start_reason": "", "anchor_entry_id": childAnchor(handle, loopName),
		"parent_fork_tool_call_id": frozen.ParentCallID,
		"started_at":               frozen.StartedAt.Format(time.RFC3339Nano), "duration_ms": duration, "status": status,
	})
	if _, err := handle.Append(finishCtx, sessions.Entry{Kind: "run_timing", LoopName: loopName,
		Extra: map[string]json.RawMessage{"data": data}}); err != nil {
		return ToolResult{Interrupted: true}
	}
	return result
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

func projectChildContext(atoms []serverapi.Atom, loopName, branchTip string, entries []sessions.Entry) ([]sessions.Entry, error) {
	history := sessions.History{ActiveBranch: branchTip}
	for _, entry := range entries {
		if entry.LoopName == loopName {
			history.Entries = append(history.Entries, entry)
		}
	}
	records, err := contextprojection.Project(append([]serverapi.Atom(nil), atoms...), history)
	for i := range records {
		records[i].LoopName = loopName
	}
	return records, err
}

func appendChildContext(ctx context.Context, handle *runner.RunHandle, atoms []serverapi.Atom, loopName, branchTip string, entries []sessions.Entry) (string, []sessions.Entry, error) {
	records, err := projectChildContext(atoms, loopName, branchTip, entries)
	if err != nil {
		return branchTip, nil, err
	}
	writtenRecords := make([]sessions.Entry, 0, len(records))
	for _, record := range records {
		record.ParentID = branchTip
		written, err := handle.Append(ctx, record)
		if err != nil {
			return branchTip, nil, err
		}
		branchTip = written.ID
		writtenRecords = append(writtenRecords, written)
	}
	return branchTip, writtenRecords, nil
}

func childInitialPrompt(frozen childSpec) map[string]any {
	content := "# 你的任务\n\n" + frozen.Prompt
	if frozen.ParentSummary != "" {
		content = frozen.ParentSummary + "\n\n---\n\n" + content
	}
	return map[string]any{"role": "user", "content": content}
}

func (e *Engine) continueChild(ctx context.Context, handle *runner.RunHandle, tool Tool, frozen childSpec,
	credential serverapi.Credential, loopName, branchTip string, messages []any, startTurn int) ToolResult {
	identity := llm.CallIdentityFromContext(ctx)
	identity.ParentLoopName, identity.LoopName, identity.CallRole = identity.LoopName, loopName, "main"
	ctx = llm.WithCallIdentity(ctx, identity)
	callID, description := frozen.ParentCallID, frozen.Description
	tools, toolTokens := llm.PrepareTools(frozen.Tools)
	var executor hooks.Executor
	if value, ok := tool.(hooks.Executor); ok {
		executor = value
	}
	configs, _ := ctx.Value(hookConfigKey{}).([]json.RawMessage)
	hookRunner := hooks.New(configs, executor)

	lastOutput := ""
	for _, item := range messages {
		if message, ok := item.(map[string]any); ok && message["role"] == "assistant" {
			if content, ok := message["content"].(string); ok && strings.TrimSpace(content) != "" {
				lastOutput = content
			}
		}
	}
	imageCache := map[string]string{}
	buildMessages := func(request *llm.Request, provider serverapi.Provider, apiBase string) error {
		conversation, err := prepareConversation(frozen.SystemPrompt, messages, provider, apiBase, e.Workspace, frozen.SessionID, imageCache)
		if err != nil {
			return err
		}
		request.Messages, request.PayloadImageRefs = conversation, payloadImageRefs(frozen.SessionID, imageCache)
		return nil
	}
	for turn := startTurn; turn < frozen.MaxTurns; turn++ {
		request := frozen.Provider.Request(llm.Request{
			URL: credential.LLMAPIBase, APIKey: credential.LLMAPIKey,
			ProxyURL: credential.LLMProxyURL,
			Tools:    tools, ToolTokens: toolTokens, Headers: credential.LLMHeaders,
			ExtraBody: credential.LLMExtraBody,
		})
		provider, apiBase := currentMessageConfig(ctx, frozen.Provider, credential.LLMAPIBase)
		if err := buildMessages(&request, provider, apiBase); err != nil {
			return ToolResult{Output: "子智能体消息准备失败", IsError: true}
		}
		callCtx := context.WithValue(ctx, modelMessagesKey{}, modelMessages{messageOptions(provider, apiBase), buildMessages})
		answer, err := modelForContext(ctx, e.Model).Complete(callCtx, request, nil)
		if err == nil && strings.TrimSpace(answer.Content) == "" && len(answer.ToolCalls) == 0 {
			err = errors.New("模型未返回有效内容，请重试")
		}
		if err != nil {
			if _, partialErr := appendInterruptedAssistant(ctx, handle, loopName, branchTip, "", callID, answer, ctx.Err() != nil, ""); partialErr != nil {
				return ToolResult{Interrupted: true}
			}
			return ToolResult{Output: "子智能体请求失败", IsError: true}
		}
		argumentFailures := sanitizeToolArguments(&answer)
		assistant := answerMessage(answer)
		assistant["_parent_fork_tool_call_id"] = callID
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
			name := resolveToolName(frozen.ToolNames, call.Function.Name)
			var result ToolResult
			if failure, invalid := argumentFailures[call.ID]; invalid {
				result = failure
			} else if name == "" {
				result = ToolResult{Output: fmt.Sprintf("Tool '%s' is not registered", call.Function.Name), IsError: true}
			} else if strings.HasPrefix(loopName, "workflow:") && name == "builtin:AskUserQuestion" {
				result = ToolResult{Output: "工作流步骤不能向用户提问", IsError: true}
			} else {
				result, arguments = callTool(ctx, tool, hookRunner, frozen.SessionID, loopName, name, call.ID, arguments, frozen.ToolIntentOnly[name])
			}
			if strings.HasPrefix(loopName, "workflow:") && result.Pause != nil {
				result = ToolResult{Output: "工作流步骤不能暂停等待用户", IsError: true}
			}
			if name == "builtin:BgBash" && !result.IsError && !result.Interrupted {
				e.publishBackgroundStarted(ctx, frozen.SessionID, loopName, arguments, result)
			}
			if result.Interrupted && len(result.CompletedEvidence) == 0 {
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
				anchor, _ := json.Marshal(frozen.ParentTip)
				entry := sessions.Entry{Kind: "child_pause", LoopName: "root",
					Extra: map[string]json.RawMessage{"data": raw, "parent_tip": anchor}}
				if _, err := handle.Append(ctx, entry); err != nil {
					return ToolResult{Interrupted: true}
				}
				return ToolResult{Pause: pause}
			}
			resultCtx := ctx
			if ctx.Err() != nil && len(result.CompletedEvidence) > 0 {
				var cancel context.CancelFunc
				resultCtx, cancel = context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
				defer cancel()
			}
			branchTip, err = commitToolRecords(resultCtx, handle, tool, e.Server,
				serverapi.Lookup{SessionID: frozen.SessionID, UserID: frozen.UserID}, loopName, branchTip, &result)
			if err != nil {
				return ToolResult{Interrupted: true}
			}
			var content any = result.Output
			if len(result.ExtraContent) > 0 {
				content = append([]any{map[string]any{"type": "text", "text": result.Output}}, result.ExtraContent...)
			}
			message := map[string]any{"role": "tool", "tool_call_id": call.ID, "name": name, "content": content,
				"_error": result.IsError, "_parent_fork_tool_call_id": callID}
			attachEvidence(resultCtx, message, result, loopName, branchTip)
			applyWorkspaceMetadata(message, result.Metadata)
			presentation := normalizeToolPresentation(message)
			presentation = append(presentation, trustedPluginPresentation(message, result.PluginPresentation)...)
			entry, err := appendLoopMessage(resultCtx, handle, loopName, branchTip, message)
			if err != nil {
				return ToolResult{Interrupted: true}
			}
			branchTip = entry.ID
			branchTip, err = appendToolPresentation(resultCtx, handle, loopName, branchTip, presentation)
			if err != nil {
				return ToolResult{Interrupted: true}
			}
			if result.Interrupted {
				return ToolResult{Interrupted: true}
			}
			if projected, ok := entryModelMessage(entry); ok {
				messages = append(messages, projected)
			} else {
				messages = append(messages, modelMessage(message))
			}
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
	return appendLoopMessageWithExtra(ctx, handle, loopName, parent, message, nil)
}

func appendLoopMessageWithExtra(ctx context.Context, handle *runner.RunHandle, loopName, parent string, message any, extra map[string]json.RawMessage) (sessions.Entry, error) {
	raw, err := json.Marshal(message)
	if err != nil {
		return sessions.Entry{}, err
	}
	return handle.Append(ctx, sessions.Entry{Kind: "message", ID: newID("msg"), ParentID: parent,
		LoopName: loopName, Timestamp: time.Now().UTC().Format(time.RFC3339Nano), Message: raw, Extra: extra})
}
