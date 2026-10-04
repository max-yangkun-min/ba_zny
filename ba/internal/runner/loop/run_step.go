package loop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/compaction"
	"github.com/blade-hq/blade-agent/ba/internal/runner/hooks"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
)

func (r *runState) prepareSteps() {
	r.mcpIdentities = catalogMCPIdentities(r.spec.MCPToolSnapshot)
	r.lastTurnID = ""
	r.firstIndex = 0
	if r.resuming {
		state := r.handle.ResumeFrom
		r.lastTurnID = state.TurnID
		r.firstIndex, r.maxTurns = state.StepIndex+1, state.TurnLimit
		r.prompt, r.compactedThisRun, r.noToolRetries = state.SystemPrompt, state.Compacted, state.NoToolRetries
		r.lastOutput, r.toolCallLog = state.LastOutput, state.ToolCallLog
	}
}
func (r *runState) runStep(index int) (bool, error) {
	e := r.e

	if index > 0 && e.draining.Load() {
		return true, r.handoff(index)
	}

	completions, err := r.handle.TakeBackgroundNotifications(r.ctx, e.Workspace, r.lookup.SessionID)
	if err != nil {
		return true, err
	}
	for _, entry := range completions {
		r.branchTip = entry.ID
		var message map[string]any
		if json.Unmarshal(entry.Message, &message) == nil {
			r.messages = append(r.messages, modelMessage(message))
		}
	}
	if err := r.review.collect(); err != nil {
		return true, err
	}
	_, stopped, err := r.drainInputs()
	if err != nil {
		return true, err
	}
	if stopped {
		return true, r.endRun(sessions.RunOutcome{Status: "interrupted", FinishReason: "user_stop"})
	}
	if r.spec.CompactionRatio > 0 && !r.compactedThisRun {
		if compactTip, compactErr := r.compact(r.branchTip, "auto"); compactErr == nil {
			r.compactedThisRun = true
			if err := r.rehydrateAfterCompaction(compactTip); err != nil {
				return true, err
			}
		} else if errors.Is(compactErr, context.Canceled) && r.workCtx.Err() != nil {
			if _, _, err := r.handle.DrainRunCommands(r.ctx, r.claim.Request.RunID, r.branchTip, true); err != nil {
				return true, err
			}
			return true, r.endRun(sessions.RunOutcome{Status: "interrupted", FinishReason: "user_stop"})
		} else if !errors.Is(compactErr, compaction.ErrSkipped) && e.Logger != nil {
			e.Logger.Warn("pre-request compaction failed", "session_id", r.lookup.SessionID, "error_type", fmt.Sprintf("%T", compactErr))
		}
	}
	stepStarted := time.Now()
	if updated, err := e.Server.RenderSystemSections(r.ctx, r.lookup, r.spec); err == nil && updated != "" {
		r.prompt = updated
	}
	boundary := sessions.StepBoundary{
		RunID: r.claim.Request.RunID, StepIndex: index, TurnLimit: r.maxTurns,
		TurnID: newID("turn"), BranchTip: r.branchTip,
	}
	step, err := sessions.StepEntry("step_start", boundary)
	if err != nil {
		return true, err
	}
	if index == 0 && !r.resuming {
		var memoryHitIDs []int64
		for _, atom := range r.atoms {
			if atom.Name == "memory" && atom.Status == "present" {
				memoryHitIDs = append(memoryHitIDs, atom.MemoryHitIDs...)
			}
		}
		if len(memoryHitIDs) > 0 {
			slices.Sort(memoryHitIDs)
			memoryHitIDs = slices.Compact(memoryHitIDs)
			if step.Extra == nil {
				step.Extra = map[string]json.RawMessage{}
			}
			step.Extra["memory_hit_ids"], _ = json.Marshal(memoryHitIDs)
		}
	}
	start, err := r.handle.Append(r.ctx, step)
	if err != nil {
		return true, err
	}
	answer, finished, err := r.completeModel(start, boundary)
	if finished || err != nil {
		return true, err
	}

	r.lastOutput = answer.Content
	argumentFailures := sanitizeToolArguments(&answer)
	assistantMessage := answerMessage(answer)
	r.mcpIdentities.annotateAssistant(assistantMessage, r.spec.ToolNames)
	assistant, err := appendMessageWithID(r.ctx, r.handle, r.branchTip, boundary.TurnID, assistantMessage)
	if err != nil {
		return true, err
	}
	r.branchTip = assistant.ID
	r.messages = append(r.messages, modelMessage(answerMessage(answer)))
	pause, terminal, finished, err := r.runToolBatch(answer, argumentFailures)
	if finished || err != nil {
		return true, err
	}

	boundary.BranchTip = r.branchTip
	r.lastTurnID = boundary.TurnID
	endStep, err := sessions.StepEntry("step_end", boundary)
	if err != nil {
		return true, err
	}
	if _, err = r.handle.Append(r.ctx, endStep); err != nil {
		return true, err
	}
	if r.workCtx.Err() != nil {
		if _, _, err := r.drainInputs(); err != nil {
			return true, err
		}
		return true, r.endRun(sessions.RunOutcome{Status: "interrupted", FinishReason: "user_stop"})
	}
	if len(answer.ToolCalls) == 0 {
		if r.workCtx.Err() != nil {
			if _, _, err := r.drainInputs(); err != nil {
				return true, err
			}
			return true, r.endRun(sessions.RunOutcome{Status: "interrupted", FinishReason: "user_stop"})
		}
	}
	_ = start // durable step_start is also the delta cursor for future streaming.
	if terminal != nil {
		structured, err := json.Marshal(terminal)
		if err != nil {
			return true, err
		}
		status := "completed"
		if message, _ := terminal["err_msg"].(string); strings.TrimSpace(message) != "" {
			status = "failed"
		}
		observability.Step("terminal_tool", time.Since(stepStarted))
		return true, r.finishAndCompact(sessions.RunOutcome{Status: status, FinishReason: "terminal_tool", StructuredResult: structured})
	}
	if pause != nil {
		pauseData, err := json.Marshal(pause)
		if err != nil {
			return true, err
		}
		observability.Step("paused", time.Since(stepStarted))
		err = r.endRun(sessions.RunOutcome{Status: "waiting_for_input", FinishReason: "paused", PauseToolData: pauseData})
		if err == nil && !r.runCancelled() {
			r.runStatus = "paused"
		}
		return true, err
	}
	if len(answer.ToolCalls) == 0 {
		stopHook := r.hookRunner.Run(r.ctx, hooks.Event{Name: "Stop", SessionID: r.lookup.SessionID, LastText: answer.Content})
		if stopHook.Decision == "deny" {
			if shouldReviewText(answer.Content) {
				r.review.schedule("text_output")
			}
			reminder := map[string]any{"role": "user", "content": stopHook.Reason}
			entry, err := appendMessage(r.ctx, r.handle, r.branchTip, reminder)
			if err != nil {
				return true, err
			}
			r.branchTip = entry.ID
			r.messages = append(r.messages, reminder)
			return false, nil
		}
		if r.spec.Headless {
			r.noToolRetries++
			if r.noToolRetries <= 2 {
				if shouldReviewText(answer.Content) {
					r.review.schedule("text_output")
				}
				reminder := map[string]any{"role": "user", "content": "当前是 headless 执行模式，必须调用 submit_result 工具交付最终结果。如果无法完成，请在 err_msg 字段写明原因。"}
				entry, err := appendMessage(r.ctx, r.handle, r.branchTip, reminder)
				if err != nil {
					return true, err
				}
				r.branchTip = entry.ID
				r.messages = append(r.messages, reminder)
				if index+1 >= r.maxTurns {
					r.maxTurns = index + 2
				}
				return false, nil
			}
			result := map[string]any{"description": "提交缺失", "err_msg": "未通过 submit_result 交付最终结果"}
			if len(r.spec.OutputSchema) == 0 || string(r.spec.OutputSchema) == "null" {
				result["result"] = answer.Content
			}
			structured, _ := json.Marshal(result)
			return true, r.finishAndCompact(sessions.RunOutcome{Status: "failed", FinishReason: "missing_result", StructuredResult: structured})
		}
		if count, stopped, err := r.drainInputs(); err != nil {
			return true, err
		} else if stopped {
			return true, r.endRun(sessions.RunOutcome{Status: "interrupted", FinishReason: "user_stop"})
		} else if count > 0 {
			if shouldReviewText(answer.Content) {
				r.review.schedule("text_output")
			}
			if index+1 >= r.maxTurns {
				r.maxTurns = index + 2
			}
			observability.Step("supplement", time.Since(stepStarted))
			return false, nil
		}
		observability.Step("completed", time.Since(stepStarted))
		if r.workCtx.Err() != nil {
			if _, _, err := r.drainInputs(); err != nil {
				return true, err
			}
			return true, r.endRun(sessions.RunOutcome{Status: "interrupted", FinishReason: "user_stop"})
		}
		return true, r.finishAndCompact(sessions.RunOutcome{Status: "completed", FinishReason: "completed"})
	}
	observability.Step("tools", time.Since(stepStarted))

	return false, nil
}

func (r *runState) completeModel(start sessions.Entry, boundary sessions.StepBoundary) (llm.Message, bool, error) {
	e := r.e

	conversation, err := prepareConversation(r.prompt, r.messages, r.spec.Provider, r.credentials.LLMAPIBase, e.Workspace, r.lookup.SessionID, r.imageCache)
	if err != nil {
		return llm.Message{}, true, err
	}
	tools := decodeModelTools(r.spec.Tools)
	llmCtx, finishLLM := e.Tracing.Start(r.workCtx, "llm.request", "llm.response", r.lookup.SessionID, r.claim.Request.RunID,
		map[string]any{"model": r.spec.Provider.Model, "message_count": len(conversation), "tool_count": len(tools)})
	var deltaSeq uint64
	request := r.spec.Provider.Request(llm.Request{
		URL: r.credentials.LLMAPIBase, APIKey: r.credentials.LLMAPIKey,
		Messages: conversation, Tools: tools,
		Headers: r.credentials.LLMHeaders, ExtraBody: r.credentials.LLMExtraBody,
		PayloadImageRefs: payloadImageRefs(r.lookup.SessionID, r.imageCache),
	})
	onDelta := func(delta llm.DeltaEvent) {
		if delta.Reset {
			deltaSeq = 0
			_ = e.Redis.Publish(llmCtx, runner.Event{SessionID: r.lookup.SessionID,
				Kind: "llm_reset", StepLogSeq: start.LogSeq})
			return
		}
		deltaSeq++
		payload, _ := json.Marshal(delta)
		_ = e.Redis.Publish(llmCtx, runner.Event{SessionID: r.lookup.SessionID,
			Kind: "llm_delta", StepLogSeq: start.LogSeq, DeltaSeq: deltaSeq, Payload: payload})
	}
	answer, err := e.Model.Complete(llmCtx, request, onDelta)
	overflowFailure := ""
	traceClosed := false
	if errors.Is(err, llm.ErrContextLengthExceeded) && r.workCtx.Err() == nil {
		finishLLM(map[string]any{"status": "context_overflow"})
		traceClosed = true
		compactTip, compactErr := r.compact(r.branchTip, "forced_retry")
		if compactErr == nil {
			r.compactedThisRun = true
			if err = r.rehydrateAfterCompaction(compactTip); err != nil {
				return llm.Message{}, true, err
			}
			retry, prepareErr := prepareConversation(r.prompt, r.messages, r.spec.Provider, r.credentials.LLMAPIBase, e.Workspace, r.lookup.SessionID, r.imageCache)
			if prepareErr != nil {
				return llm.Message{}, true, prepareErr
			}
			request.Messages = retry
			deltaSeq = 0
			_ = e.Redis.Publish(r.workCtx, runner.Event{SessionID: r.lookup.SessionID,
				Kind: "llm_reset", StepLogSeq: start.LogSeq})
			llmCtx, finishLLM = e.Tracing.Start(r.workCtx, "llm.request", "llm.response", r.lookup.SessionID, r.claim.Request.RunID,
				map[string]any{"model": r.spec.Provider.Model, "message_count": len(retry), "tool_count": len(tools)})
			traceClosed = false
			answer, err = e.Model.Complete(llmCtx, request, onDelta)
			if errors.Is(err, llm.ErrContextLengthExceeded) {
				overflowFailure = "上下文整理后仍超出模型限制，请开启新会话"
			}
		} else {
			overflowFailure = "当前对话超出模型上下文限制，请开启新会话"
			if !errors.Is(compactErr, compaction.ErrSkipped) && e.Logger != nil {
				e.Logger.Warn("forced compaction failed", "session_id", r.lookup.SessionID, "error_type", fmt.Sprintf("%T", compactErr))
			}
		}
	}
	if err == nil && strings.TrimSpace(answer.Content) == "" && len(answer.ToolCalls) == 0 {
		err = errors.New("模型未返回有效内容，请重试")
	}
	if err != nil {
		if r.workCtx.Err() == nil {
			r.runStatus = "failed"
		}
		if !traceClosed {
			finishLLM(map[string]any{"status": "error"})
		}
		var partialErr error
		r.branchTip, partialErr = appendInterruptedAssistant(r.ctx, r.handle, "root", r.branchTip, boundary.TurnID, "", answer, r.workCtx.Err() != nil, func(message map[string]any) { r.mcpIdentities.annotateAssistant(message, r.spec.ToolNames) })
		if partialErr != nil {
			return llm.Message{}, true, errors.Join(err, partialErr)
		}
		if overflowFailure != "" && r.workCtx.Err() == nil {
			boundary.BranchTip = r.branchTip
			endStep, _ := sessions.StepEntry("step_end", boundary)
			if _, appendErr := r.handle.Append(r.ctx, endStep); appendErr != nil {
				return llm.Message{}, true, appendErr
			}
			return llm.Message{}, true, r.endRun(sessions.RunOutcome{Status: "failed", FinishReason: "context_length_exceeded", Error: overflowFailure})
		}
		if r.workCtx.Err() != nil {
			boundary.BranchTip = r.branchTip
			endStep, _ := sessions.StepEntry("step_end", boundary)
			if _, appendErr := r.handle.Append(r.ctx, endStep); appendErr != nil {
				return llm.Message{}, true, appendErr
			}
			if _, _, drainErr := r.drainInputs(); drainErr != nil {
				return llm.Message{}, true, drainErr
			}
			return llm.Message{}, true, r.endRun(sessions.RunOutcome{Status: "interrupted", FinishReason: "user_stop"})
		}
		return llm.Message{}, true, err
	}
	finishLLM(map[string]any{"status": "ok", "content_len": len([]rune(answer.Content)), "tool_call_count": len(answer.ToolCalls)})
	return answer, false, nil
}
