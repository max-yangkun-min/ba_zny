package loop

import (
	"context"
	"encoding/json"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
)

func answerMessage(answer llm.Message) map[string]any {
	raw, _ := json.Marshal(answer)
	var message map[string]any
	_ = json.Unmarshal(raw, &message)
	return message
}

// The provider may fail after the user has seen text, thinking or tool creation.
// Persist that same turn and pair every incomplete tool without executing it.
func appendInterruptedAssistant(ctx context.Context, handle *runner.RunHandle, loopName, parent, turnID, parentCallID string, answer llm.Message, interrupted bool, annotate ...func(map[string]any)) (string, error) {
	if interrupted && answer.Content == "" && answer.Reasoning == "" && len(answer.ToolCalls) == 0 {
		return parent, nil
	}
	sanitizeToolArguments(&answer)
	answer.Role = "assistant"
	message := answerMessage(answer)
	for _, apply := range annotate {
		apply(message)
	}
	if interrupted {
		message["_interrupted"] = true
	} else {
		message["_error"] = true
		message["_error_message"] = "模型请求失败，已保留中断前的内容"
	}
	if parentCallID != "" {
		message["_parent_fork_tool_call_id"] = parentCallID
	}
	raw, err := json.Marshal(message)
	if err != nil {
		return parent, err
	}
	if turnID == "" {
		turnID = newID("msg")
	}
	entry, err := handle.Append(context.WithoutCancel(ctx), sessions.Entry{Kind: "message", ID: turnID, ParentID: parent, LoopName: loopName, Timestamp: time.Now().UTC().Format(time.RFC3339Nano), Message: raw})
	if err != nil {
		return parent, err
	}
	parent = entry.ID
	annotatedCalls, _ := message["tool_calls"].([]any)
	for index, call := range answer.ToolCalls {
		failure := map[string]any{"role": "tool", "tool_call_id": call.ID, "content": "模型响应已中断，此工具未执行", "_error": true}
		if index < len(annotatedCalls) {
			annotated, _ := annotatedCalls[index].(map[string]any)
			if annotated["id"] == call.ID {
				if identity, ok := annotated["mcp_identity"].(mcpIdentity); ok {
					annotateMCPResultIdentity(failure, identity)
				}
			}
		}
		if parentCallID != "" {
			failure["_parent_fork_tool_call_id"] = parentCallID
		}
		raw, _ = json.Marshal(failure)
		entry, err = handle.Append(context.WithoutCancel(ctx), sessions.Entry{Kind: "message", ID: newID("msg"), ParentID: parent, LoopName: loopName, Timestamp: time.Now().UTC().Format(time.RFC3339Nano), Message: raw})
		if err != nil {
			return parent, err
		}
		parent = entry.ID
	}
	return parent, nil
}
