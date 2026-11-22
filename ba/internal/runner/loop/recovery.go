package loop

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

const unknownToolOutcome = "工具执行结果未确认。服务中断前它可能已经完成或仍在执行。请先通过查询状态、读取结果文件或其他只读方式核对实际结果，再继续任务；不要直接重复可能产生副作用的操作。"

func recoverToolResults(ctx context.Context, handle *runner.RunHandle, loopName string) error {
	history, err := handle.History()
	if err != nil {
		return err
	}
	results := map[string]bool{}
	entries := history.ActiveBranchEntries()
	if loopName != "root" {
		entries = history.Entries
	}
	tip := history.ActiveBranch
	for _, entry := range entries {
		if entry.LoopName != loopName && !(loopName == "root" && entry.LoopName == "") {
			continue
		}
		if loopName != "root" && entry.ID != "" {
			tip = entry.ID
		}
		var message map[string]any
		if json.Unmarshal(entry.Message, &message) == nil && message["role"] == "tool" && !truthy(message["_tool_pending"]) {
			id, _ := message["tool_call_id"].(string)
			results[id] = true
		}
		if entry.Kind == "tool_result" || entry.Kind == "ask_user_answer" {
			data := entryData(entry)
			id, _ := data["tool_call_id"].(string)
			results[id] = true
		}
	}
	for _, entry := range entries {
		if entry.LoopName != loopName && !(loopName == "root" && entry.LoopName == "") {
			continue
		}
		var message map[string]any
		if json.Unmarshal(entry.Message, &message) != nil || message["role"] != "assistant" {
			continue
		}
		for _, call := range decodeToolCalls(message["tool_calls"]) {
			if results[call.ID] {
				continue
			}
			written, appendErr := appendLoopMessage(ctx, handle, loopName, tip, map[string]any{"role": "tool", "tool_call_id": call.ID, "name": call.Function.Name, "content": unknownToolOutcome, "_error": true, "_result_unknown": true})
			if appendErr != nil {
				return appendErr
			}
			tip = written.ID
			results[call.ID] = true
		}
	}
	return nil
}

func truthy(value any) bool { b, _ := value.(bool); return b }

func (r *runState) recoverRun() (bool, error) {
	if !r.recovering {
		return false, nil
	}
	entries, stopped, err := r.handle.DrainRunCommands(r.ctx, r.claim.Request.RunID, r.history.ActiveBranch, true)
	_ = entries
	if err != nil {
		return true, err
	}
	r.history, err = r.handle.History()
	if err != nil {
		return true, err
	}
	if err := r.closeRecoveryStep(); err != nil {
		return true, err
	}
	action := runner.RecoveryIntent(r.history)
	if stopped || action == runner.RecoveryStop {
		action = runner.RecoveryStop
	}
	if finished, err := r.finishRecoveredControl(action); finished || err != nil {
		return finished, err
	}
	if r.recoveredChatStart().pending() {
		r.spec.BranchTip = r.history.ActiveBranch
		return false, nil
	}
	r.restoreRecoveredTerminal()
	if err := r.recoverChildren(r.pendingTerminal == nil); err != nil {
		return true, err
	}
	if r.pendingPause != nil {
		finished := r.handle
		r.handle = nil
		return true, r.endOwned(r.ctx, finished, pausedOutcome(r.pendingPause))
	}
	if err := recoverToolResults(r.ctx, r.handle, "root"); err != nil {
		return true, err
	}
	r.history, err = r.handle.History()
	r.spec.BranchTip = r.history.ActiveBranch
	return false, err
}

func (r *runState) finishRecoveredControl(action runner.RecoveryAction) (bool, error) {
	var outcome sessions.RunOutcome
	switch action {
	case runner.RecoveryStop:
		r.stopRequested.Store(true)
		outcome = sessions.RunOutcome{Status: "interrupted", FinishReason: "user_stop"}
	case runner.RecoveryWait:
		if err := r.recoverChildren(false); err != nil {
			return true, err
		}
		outcome = pausedOutcome(runner.RecoveryPause(r.history))
	default:
		return false, nil
	}
	finished := r.handle
	r.handle = nil
	return true, r.endOwned(r.ctx, finished, outcome)
}

func (r *runState) restoreRecoveredTerminal() {
	start := sessions.ActiveBusinessRun(r.history)
	if start == nil || start.Kind != "run_start" {
		return
	}
	for _, entry := range r.history.ActiveBranchEntries() {
		if entry.LogSeq <= start.LogSeq || entry.Kind != "message" || (entry.LoopName != "" && entry.LoopName != "root") {
			continue
		}
		var message map[string]any
		if json.Unmarshal(entry.Message, &message) != nil {
			continue
		}
		if message["role"] == "user" {
			r.pendingTerminal = nil
		}
		if terminal, ok := message["_terminal_result"].(map[string]any); ok {
			r.pendingTerminal = terminal
		}
	}
}

func (r *runState) recoveryStep() (*sessions.StepBoundary, bool) {
	var latest *sessions.StepBoundary
	ended := map[string]bool{}
	for _, entry := range r.history.Entries {
		if entry.Kind != "step_start" && entry.Kind != "step_end" {
			continue
		}
		raw, _ := json.Marshal(entry)
		var state sessions.StepBoundary
		if json.Unmarshal(raw, &state) != nil || state.RunID != r.claim.Request.RunID {
			continue
		}
		if entry.Kind == "step_start" {
			latest = &state
		} else {
			ended[state.TurnID] = true
		}
	}
	return latest, latest != nil && ended[latest.TurnID]
}

func (r *runState) closeRecoveryStep() error {
	step, ended := r.recoveryStep()
	if step == nil || ended {
		return nil
	}
	step.BranchTip = r.history.ActiveBranch
	entry, err := sessions.StepEntry("step_end", *step)
	if err != nil {
		return err
	}
	_, err = r.handle.Append(r.ctx, entry)
	return err
}

func (r *runState) recoverChildren(resumeActive bool) error {
	history, err := r.handle.History()
	if err != nil {
		return err
	}
	ended := map[string]sessions.Entry{}
	parentResults := map[string]bool{}
	waitingRuns := map[string]bool{}
	for _, entry := range history.Entries {
		if entry.Kind == "loop_ended" {
			ended[entry.LoopName] = entry
		}
		if entry.Kind == "run_end" {
			var id string
			_ = json.Unmarshal(entry.Extra["run_id"], &id)
			waitingRuns[id] = sessions.BusinessRunStatus(entry) == "waiting_for_input"
		}
	}
	rootTip := ""
	activeCalls := map[string]bool{}
	for _, entry := range history.ActiveBranchEntries() {
		if entry.LoopName != "root" && entry.LoopName != "" {
			continue
		}
		if entry.ID != "" && !sessions.IsDetachedAnnotation(entry.Kind) {
			rootTip = entry.ID
		}
		var message map[string]any
		if json.Unmarshal(entry.Message, &message) != nil {
			continue
		}
		if message["role"] == "assistant" {
			for _, call := range decodeToolCalls(message["tool_calls"]) {
				activeCalls[call.ID] = true
			}
		}
		if message["role"] == "tool" {
			id, _ := message["tool_call_id"].(string)
			parentResults[id] = !truthy(message["_tool_pending"])
		}
	}
	for _, entry := range history.Entries {
		if entry.Kind != "loop_started" {
			continue
		}
		// Workflow agent steps share one parent call with commands and branches.
		// Only the workflow owns that result; the root repair below reports an
		// unknown overall outcome instead of promoting one step to success.
		if strings.HasPrefix(entry.LoopName, "workflow:") {
			continue
		}
		var id string
		_ = json.Unmarshal(entry.Extra["run_id"], &id)
		if id != r.claim.Request.RunID && !(r.childContinuation && waitingRuns[id]) {
			continue
		}
		var frozen childSpec
		if json.Unmarshal(entry.Extra["loop_spec"], &frozen) != nil || !activeCalls[frozen.ParentCallID] || parentResults[frozen.ParentCallID] {
			continue
		}
		var result ToolResult
		if end, ok := ended[entry.LoopName]; ok {
			_ = json.Unmarshal(end.Extra["result"], &result.Output)
			_ = json.Unmarshal(end.Extra["is_error"], &result.IsError)
		} else {
			if !resumeActive {
				continue
			}
			if err := recoverToolResults(r.ctx, r.handle, entry.LoopName); err != nil {
				return err
			}
			fresh, err := r.handle.History()
			if err != nil {
				return err
			}
			contexts, interactions := modelChildHistory(fresh.Entries, entry.LoopName)
			messages := []any{}
			for _, raw := range frozen.ParentHistorySnapshot {
				var message map[string]any
				if json.Unmarshal(raw, &message) == nil {
					messages = append(messages, message)
				}
			}
			messages = append(messages, contexts...)
			messages = append(messages, childInitialPrompt(frozen))
			messages = append(messages, interactions...)
			config, _, err := r.model.snapshot(r.workCtx)
			if err != nil {
				return err
			}
			frozen.Provider = config.Provider
			turns, tip := 0, frozen.ParentTip
			for _, childEntry := range fresh.Entries {
				if childEntry.LoopName != entry.LoopName {
					continue
				}
				if childEntry.ID != "" {
					tip = childEntry.ID
				}
				var message map[string]any
				if json.Unmarshal(childEntry.Message, &message) == nil && message["role"] == "assistant" {
					turns++
				}
			}
			last, _ := messages[len(messages)-1].(map[string]any)
			if last["role"] == "assistant" && len(decodeToolCalls(last["tool_calls"])) == 0 && !truthy(last["_error"]) && contentText(last["content"]) != "" {
				result.Output = contentText(last["content"])
			} else {
				tool, err := r.e.NewTools(r.workCtx, r.spec, config.Credential, r.env)
				if err != nil {
					return err
				}
				done := make(chan ToolResult, 1)
				handle := r.handle
				go func() {
					defer tool.Close()
					done <- r.e.continueChild(r.workCtx, handle, tool, frozen, config.Credential, entry.LoopName, tip, repairToolSequences(messages), turns)
				}()
				select {
				case result = <-done:
				case <-r.workCtx.Done():
					return r.workCtx.Err()
				}
			}
			result = r.e.finishChild(r.ctx, r.handle, r.claim.Request.RunID, entry.LoopName, frozen, result)
			if result.Interrupted {
				return errors.New("子任务执行结果未能确认")
			}
			if result.Pause != nil {
				r.pendingPause = result.Pause
				return nil
			}
		}
		parent, err := appendLoopMessage(r.ctx, r.handle, "root", rootTip, map[string]any{"role": "tool", "tool_call_id": frozen.ParentCallID, "name": "fork:Agent", "content": result.Output, "_error": result.IsError})
		if err != nil {
			return err
		}
		rootTip = parent.ID
	}
	return nil
}

func (r *runState) recoveredAnswer() bool {
	if !r.recovering || r.headless {
		return false
	}
	for i := len(r.messages) - 1; i >= 0; i-- {
		message, _ := r.messages[i].(map[string]any)
		if message["role"] == "system" {
			continue
		}
		if message["role"] != "assistant" || truthy(message["_error"]) || len(decodeToolCalls(message["tool_calls"])) > 0 {
			return false
		}
		r.lastOutput = contentText(message["content"])
		return r.lastOutput != ""
	}
	return false
}
