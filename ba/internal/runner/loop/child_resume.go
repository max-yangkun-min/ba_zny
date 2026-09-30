package loop

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type childPause struct {
	ChildLoopName        string         `json:"child_loop_name"`
	ChildPauseToolCallID string         `json:"child_pause_tool_call_id"`
	ParentForkToolCallID string         `json:"parent_fork_tool_call_id"`
	PauseToolData        map[string]any `json:"pause_tool_data"`
}

func lastRootMessageTip(entries []sessions.Entry) string {
	for i := len(entries) - 1; i >= 0; i-- {
		entry := entries[i]
		if entry.Kind == "message" && entry.LoopName == "root" && entry.ID != "" {
			return entry.ID
		}
	}
	return ""
}

// pendingChild is reconstructed only from durable records. There is no
// process-local pause registry, so a new runner can continue the same child.
func pendingChild(entries []sessions.Entry) (childSpec, childPause, string, int, int) {
	started := make(map[string]childSpec)
	pauses := make(map[string]childPause)
	sequence := make(map[string]uint64)
	for _, entry := range entries {
		switch entry.Kind {
		case "loop_started":
			name := entry.LoopName
			if name == "" {
				continue
			}
			var candidate childSpec
			if json.Unmarshal(entry.Extra["loop_spec"], &candidate) != nil {
				continue
			}
			started[name] = candidate
		case "child_pause":
			var candidate childPause
			if json.Unmarshal(entry.Extra["data"], &candidate) == nil && started[candidate.ChildLoopName].ParentCallID != "" {
				pauses[candidate.ChildLoopName] = candidate
				sequence[candidate.ChildLoopName] = entry.LogSeq
			}
		case "loop_ended":
			name := entry.LoopName
			delete(pauses, name)
		}
	}
	var loopName string
	for name, pause := range pauses {
		if pause.ChildPauseToolCallID != "" && (loopName == "" || sequence[name] < sequence[loopName]) {
			loopName = name
		}
	}
	// An already recorded answer identifies its own pause. An incoming user
	// message cannot identify one of several pending sibling questions.
	for _, entry := range entries {
		if entry.Kind != "ask_user_answer" {
			continue
		}
		pause, ok := pauses[entry.LoopName]
		if !ok || entry.LogSeq <= sequence[entry.LoopName] {
			continue
		}
		var data struct {
			ToolCallID string `json:"tool_call_id"`
		}
		if json.Unmarshal(entry.Extra["data"], &data) == nil && data.ToolCallID == pause.ChildPauseToolCallID {
			loopName = entry.LoopName
			break
		}
	}
	frozen, pause := started[loopName], pauses[loopName]
	if loopName == "" || frozen.ParentCallID != pause.ParentForkToolCallID {
		return childSpec{}, childPause{}, "", 0, 0
	}
	turns := 0
	for _, entry := range entries {
		if entry.LoopName == loopName && entry.Kind == "message" {
			var message struct {
				Role string `json:"role"`
			}
			if json.Unmarshal(entry.Message, &message) == nil && message.Role == "assistant" {
				turns++
			}
		}
	}
	return frozen, pause, loopName, turns, len(pauses)
}

func answerText(raw json.RawMessage) string {
	var value any
	if json.Unmarshal(raw, &value) != nil {
		return ""
	}
	if text, ok := value.(string); ok {
		return strings.TrimSpace(text)
	}
	if value == nil {
		return ""
	}
	encoded, _ := json.Marshal(value)
	return string(encoded)
}

func (e *Engine) resumeChild(ctx context.Context, handle *runner.RunHandle, tool Tool,
	runID, parentTip string, entries []sessions.Entry, input *runner.ChatInput) (string, ToolResult, bool, error) {
	frozen, pause, loopName, turns, pendingCount := pendingChild(entries)
	if pendingCount == 0 {
		return "", ToolResult{}, false, nil
	}
	answer := ""
	answered := false
	for _, entry := range entries {
		if entry.Kind != "ask_user_answer" || entry.LoopName != loopName {
			continue
		}
		var data map[string]any
		if json.Unmarshal(entry.Extra["data"], &data) != nil {
			continue
		}
		if data["tool_call_id"] == pause.ChildPauseToolCallID {
			answer, _ = data["answer"].(string)
			answered = true
		}
	}
	if !answered && pendingCount == 1 && input != nil {
		answer = answerText(input.Message)
	}
	if strings.TrimSpace(answer) == "" {
		return "", ToolResult{Pause: pause.PauseToolData}, true, nil
	}
	modelInput, _ := json.Marshal(map[string]any{"model_override": frozen.Provider.Model})
	credential, err := e.Server.GetCredential(ctx, serverapi.Lookup{
		SessionID: frozen.SessionID, UserID: frozen.UserID, Input: modelInput,
	})
	if err != nil {
		return "", ToolResult{}, true, err
	}
	if !answered {
		data, _ := json.Marshal(map[string]any{"tool_call_id": pause.ChildPauseToolCallID, "answer": answer})
		entry := sessions.Entry{Kind: "ask_user_answer", LoopName: loopName,
			Extra: map[string]json.RawMessage{"data": data}}
		if _, err := handle.Append(ctx, entry); err != nil {
			return "", ToolResult{}, true, err
		}
	}
	messages := childInitialMessages(frozen)
	childTip := frozen.ParentTip
	for _, entry := range entries {
		if entry.LoopName != loopName || entry.Kind != "message" {
			continue
		}
		var message map[string]any
		if json.Unmarshal(entry.Message, &message) != nil {
			continue
		}
		messages = append(messages, modelMessage(message))
		childTip = entry.ID
	}
	answerMessage := map[string]any{"role": "tool", "tool_call_id": pause.ChildPauseToolCallID,
		"name": "builtin:AskUserQuestion", "content": answer,
		"_parent_fork_tool_call_id": frozen.ParentCallID}
	written, err := appendLoopMessage(ctx, handle, loopName, childTip, answerMessage)
	if err != nil {
		return "", ToolResult{}, true, err
	}
	messages = append(messages, modelMessage(answerMessage))
	result := e.continueChild(ctx, handle, tool, frozen, credential, runID, loopName, written.ID, messages, turns)
	e.finishChild(ctx, handle, frozen.SessionID, loopName, frozen.ChildRunID,
		frozen.ParentCallID, frozen.Description, frozen.SkillID, frozen.StartedAt, result)
	if result.Pause != nil || result.Interrupted {
		return "", result, true, nil
	}
	parentResult := map[string]any{"role": "tool", "tool_call_id": frozen.ParentCallID,
		"name": "fork:Agent", "content": result.Output, "_error": result.IsError,
		"_duration_ms": time.Since(frozen.StartedAt).Milliseconds(), "_started_at": frozen.StartedAt.Format(time.RFC3339Nano)}
	parent, err := appendLoopMessage(ctx, handle, "root", parentTip, parentResult)
	if err != nil {
		return "", ToolResult{}, true, err
	}
	return parent.ID, result, true, nil
}
