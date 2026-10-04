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
	Sequence             uint64         `json:"-"`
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
func pendingChild(history sessions.History) (childSpec, childPause, string, int, int) {
	questions := sessions.PendingQuestions(history)
	children := make([]sessions.PendingQuestion, 0, len(questions))
	for _, question := range questions {
		if question.LoopName != "root" && !question.Legacy {
			children = append(children, question)
		}
	}
	if len(children) == 0 {
		return childSpec{}, childPause{}, "", 0, 0
	}
	selected := children[0]
	for _, question := range children {
		if question.Answered {
			selected = question
			break
		}
	}
	var frozen childSpec
	var startedAt uint64
	for _, entry := range history.Entries {
		if entry.Kind == "loop_started" && entry.LoopName == selected.LoopName {
			if json.Unmarshal(entry.Extra["loop_spec"], &frozen) == nil {
				startedAt = entry.LogSeq
			}
		}
	}
	pause := childPause{ChildLoopName: selected.LoopName, ChildPauseToolCallID: selected.ToolCallID,
		ParentForkToolCallID: frozen.ParentCallID, PauseToolData: selected.Pause, Sequence: selected.Sequence}
	turns := 0
	for _, entry := range history.Entries {
		if entry.LogSeq <= startedAt || entry.LogSeq > selected.Sequence || entry.LoopName != selected.LoopName || entry.Kind != "message" {
			continue
		}
		var message struct {
			Role string `json:"role"`
		}
		if json.Unmarshal(entry.Message, &message) == nil && message.Role == "assistant" {
			turns++
		}
	}
	return frozen, pause, selected.LoopName, turns, len(children)
}

func (e *Engine) resumeChild(ctx context.Context, handle *runner.RunHandle, tool Tool,
	runID, parentTip string, history sessions.History) (string, ToolResult, bool, error) {
	frozen, pause, loopName, turns, pendingCount := pendingChild(history)
	if pendingCount == 0 {
		return "", ToolResult{}, false, nil
	}
	answer := ""
	var answerEntry sessions.Entry
	for _, entry := range sessions.AnswerBranchEntries(history) {
		if entry.Kind != "ask_user_answer" || entry.LoopName != loopName || entry.LogSeq <= pause.Sequence {
			continue
		}
		var data map[string]any
		if json.Unmarshal(entry.Extra["data"], &data) != nil {
			continue
		}
		if data["tool_call_id"] == pause.ChildPauseToolCallID {
			answer, _ = data["answer"].(string)
			answerEntry = entry
		}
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
	childEntries := make([]sessions.Entry, 0)
	childTip := frozen.ParentTip
	answeredCalls := map[string]bool{pause.ChildPauseToolCallID: true}
	for _, entry := range history.Entries {
		if entry.Kind != "ask_user_answer" || entry.LoopName != loopName || entry.LogSeq > pause.Sequence {
			continue
		}
		var data map[string]any
		if json.Unmarshal(entry.Extra["data"], &data) == nil {
			if id, _ := data["tool_call_id"].(string); id != "" {
				answeredCalls[id] = true
			}
		}
	}
	for _, entry := range history.Entries {
		// Image filters target entry IDs across loops, including filters written
		// after this child paused. Keep them for the shared model projection.
		if entry.Kind == "model_image_filter" {
			childEntries = append(childEntries, entry)
			continue
		}
		if entry.LoopName != loopName || entry.LogSeq > pause.Sequence {
			continue
		}
		if entry.Kind == "message" && entry.ID != "" {
			childTip = entry.ID
			var message map[string]any
			if json.Unmarshal(entry.Message, &message) == nil && message["role"] == "tool" {
				if id, _ := message["tool_call_id"].(string); answeredCalls[id] {
					// Go persists a child answer tool row to extend the child
					// branch. Python reconstructs that row from ask_user_answer;
					// show only the synthetic copy to the model.
					continue
				}
			}
		}
		childEntries = append(childEntries, entry)
	}
	childEntries = append(childEntries, answerEntry)
	// Rebuild only from frozen child sources and this child's durable branch.
	// An explicit empty atom snapshot remains empty; never query live sources.
	childTip, contextRecords, err := appendChildContext(ctx, handle, frozen.ContextAtoms, loopName, answerEntry.ID, childEntries)
	if err != nil {
		return "", ToolResult{}, true, err
	}
	childEntries = append(childEntries, contextRecords...)
	contextMessages, interactionMessages := modelChildHistory(childEntries, loopName)
	messages := make([]any, 0, len(frozen.ParentHistorySnapshot)+len(contextMessages)+len(interactionMessages)+1)
	for _, raw := range frozen.ParentHistorySnapshot {
		var message map[string]any
		if json.Unmarshal(raw, &message) == nil && message != nil {
			messages = append(messages, message)
		}
	}
	messages = append(messages, contextMessages...)
	messages = append(messages, childInitialPrompt(frozen))
	messages = append(messages, interactionMessages...)
	messages = repairToolSequences(messages)
	answerMessage := map[string]any{"role": "tool", "tool_call_id": pause.ChildPauseToolCallID,
		"name": "builtin:AskUserQuestion", "content": answer,
		"_parent_fork_tool_call_id": frozen.ParentCallID}
	// Keep the durable answer in the visible branch. Starting from the old
	// assistant tip would silently abandon its answer when this child resumes.
	written, err := appendLoopMessage(ctx, handle, loopName, childTip, answerMessage)
	if err != nil {
		return "", ToolResult{}, true, err
	}
	result := e.continueChild(ctx, handle, tool, frozen, credential, loopName, written.ID, messages, turns)
	result = e.finishChild(ctx, handle, runID, loopName, frozen, result)
	if result.Pause != nil || result.Interrupted {
		return "", result, true, nil
	}
	entries, err := handle.Entries()
	if err != nil {
		return "", ToolResult{}, true, err
	}
	if tip := sessions.HistoryFromEntries(entries).ActiveBranch; tip != "" {
		// The parent continues after the completed child's chain, including
		// every answered question, rather than forking before those answers.
		parentTip = tip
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
