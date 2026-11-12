package loop

import (
	"context"
	"encoding/json"
	"slices"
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

func pendingChild(history sessions.History) (childSpec, childPause, string, int, int) {
	// A resumable child must have a frozen Go loop_started record. Without
	// one, PendingQuestions can only return root or legacy child questions,
	// both excluded below. Avoid decoding every historical run_spec to ask it.
	if !slices.ContainsFunc(history.Entries, func(entry sessions.Entry) bool {
		return entry.Kind == "loop_started" && entry.LoopName != "" && entry.LoopName != "root"
	}) {
		return childSpec{}, childPause{}, "", 0, 0
	}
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
	var credential serverapi.Credential
	var err error
	if live, ok := ctx.Value(liveModelKey{}).(*liveModel); ok {
		config, _, resolveErr := live.snapshot(ctx)
		credential, err = config.Credential, resolveErr
		frozen.Provider = config.Provider
	} else {
		credential, err = e.Server.GetCredential(ctx, serverapi.Lookup{SessionID: frozen.SessionID, UserID: frozen.UserID, Input: modelInput})
	}
	if err != nil {
		return "", ToolResult{}, true, err
	}
	childEntries := make([]sessions.Entry, 0)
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
		if entry.Kind == "model_image_filter" {
			childEntries = append(childEntries, entry)
			continue
		}
		if entry.LoopName != loopName || entry.LogSeq > pause.Sequence {
			continue
		}
		if entry.Kind == "message" && entry.ID != "" {
			var message map[string]any
			if json.Unmarshal(entry.Message, &message) == nil && message["role"] == "tool" {
				if id, _ := message["tool_call_id"].(string); answeredCalls[id] {
					continue
				}
			}
		}
		childEntries = append(childEntries, entry)
	}
	childEntries = append(childEntries, answerEntry)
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
	var answerExtra map[string]json.RawMessage
	for _, key := range []string{"received_at", "time_zone"} {
		if rawVal, ok := answerEntry.Extra[key]; ok && len(rawVal) > 0 {
			if answerExtra == nil {
				answerExtra = map[string]json.RawMessage{}
			}
			answerExtra[key] = rawVal
		}
	}
	written, err := appendLoopMessageWithExtra(ctx, handle, loopName, childTip, answerMessage, answerExtra)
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
