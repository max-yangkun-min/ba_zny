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
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func (r *runState) prepareSteps() {
	r.lastTurnID = ""
	r.firstIndex = 0
	if r.recovering {
		if step, _ := r.recoveryStep(); step != nil {
			r.firstIndex, r.lastTurnID = step.StepIndex, step.TurnID
			if step.TurnLimit > 0 {
				r.maxTurns = step.TurnLimit
			}
			for _, entry := range r.history.Entries {
				if entry.ID != step.TurnID {
					continue
				}
				var message map[string]any
				if json.Unmarshal(entry.Message, &message) == nil && message["role"] == "assistant" && !truthy(message["_error"]) {
					r.firstIndex++
					break
				}
			}
		}
	}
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

	if finished, err := r.collectTools(); finished || err != nil {
		return true, err
	}
	if index > 0 && e.draining.Load() && len(r.pendingTools) == 0 {
		return true, r.handoff(index)
	}

	inputCount, stopped, err := r.drainInputs()
	if err != nil {
		return true, err
	}
	if stopped {
		return true, r.endRun(sessions.RunOutcome{Status: "interrupted", FinishReason: "user_stop"})
	}
	if inputCount > 0 {
		// A new direction supersedes a finish/pause deferred by outstanding tools.
		r.pendingPause, r.pendingTerminal = nil, nil
	}
	if r.planChanged {
		if err := r.refreshPlanContext(); err != nil {
			return true, err
		}
		r.planChanged = false
	}
	if r.spec.CompactionRatio > 0 && !r.compactedThisRun && len(r.pendingTools) == 0 {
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
	r.steerDeadline = time.Time{}
	if (r.pendingPause != nil || r.pendingTerminal != nil) && len(r.pendingTools) > 0 && r.workCtx.Err() == nil {
		r.awaitToolsOrInput()
		if index+1 >= r.maxTurns {
			r.maxTurns = index + 2
		}
		return false, nil
	}
	if r.pendingPause != nil {
		return true, r.endRun(pausedOutcome(r.pendingPause))
	}
	if r.pendingTerminal != nil {
		return true, r.finishTerminal(r.pendingTerminal)
	}
	stepStarted := time.Now()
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
	if errors.Is(err, llm.ErrSteered) {
		boundary.BranchTip = r.branchTip
		end, _ := sessions.StepEntry("step_end", boundary)
		if _, err := r.handle.Append(r.ctx, end); err != nil {
			return true, err
		}
		_, stopped, err := r.drainInputs()
		r.steerDeadline = time.Time{}
		if err != nil {
			return true, err
		}
		if stopped {
			return true, r.endRun(sessions.RunOutcome{Status: "interrupted", FinishReason: "user_stop"})
		}
		if index+1 >= r.maxTurns {
			r.maxTurns = index + 2
		}
		return false, nil
	}
	if finished || err != nil {
		return true, err
	}

	r.lastOutput = answer.Content
	argumentFailures := sanitizeToolArguments(&answer)
	assistantMessage := answerMessage(answer)
	messageCtx := llm.WithCallIdentity(r.ctx, llm.CallIdentityFromContext(r.workCtx))
	assistant, err := appendMessageWithID(messageCtx, r.handle, r.branchTip, boundary.TurnID, assistantMessage)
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
	_ = start
	if count, stopped, err := r.drainInputs(); err != nil {
		return true, err
	} else if stopped {
		return true, r.endRun(sessions.RunOutcome{Status: "interrupted", FinishReason: "user_stop"})
	} else if count > 0 {
		r.pendingPause, r.pendingTerminal = nil, nil

		if index+1 >= r.maxTurns {
			r.maxTurns = index + 2
		}
		observability.Step("supplement", time.Since(stepStarted))
		return false, nil
	}
	if len(r.pendingTools) > 0 && (terminal != nil || pause != nil || len(answer.ToolCalls) == 0) {
		r.awaitToolsOrInput()
		if index+1 >= r.maxTurns {
			r.maxTurns = index + 2
		}
		return false, nil
	}
	if terminal != nil {
		observability.Step("terminal_tool", time.Since(stepStarted))
		return true, r.finishTerminal(terminal)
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
		stopHook := r.hookRunner.Run(r.workCtx, hooks.Event{Name: "Stop", SessionID: r.lookup.SessionID, LastText: answer.Content})
		if stopHook.Canceled || r.runCancelled() {
			return true, context.Canceled
		}
		if stopHook.Err != nil {
			outcome := sessions.RunOutcome{
				Status: "failed", FinishReason: "stop_hook_failed", Error: stopHook.Err.Error(), Output: answer.Content,
			}
			if r.headless {
				outcome.StructuredResult = headlessEndResult(outcome.Error, r.outputSchema, answer.Content)
			}
			return true, r.endRun(outcome)
		}
		if stopHook.Decision == "deny" {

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

func (r *runState) finishTerminal(terminal map[string]any) error {
	structured, err := json.Marshal(terminal)
	if err != nil {
		return err
	}
	status := "completed"
	if message, _ := terminal["err_msg"].(string); strings.TrimSpace(message) != "" {
		status = "failed"
	}
	return r.finishAndCompact(sessions.RunOutcome{Status: status, FinishReason: "terminal_tool", StructuredResult: structured})
}

func (r *runState) completeModel(start sessions.Entry, boundary sessions.StepBoundary) (llm.Message, bool, error) {
	e := r.e

	buildStarted := time.Now()
	request := r.spec.Provider.Request(llm.Request{
		URL: r.credentials.LLMAPIBase, APIKey: r.credentials.LLMAPIKey,
		ProxyURL: r.credentials.LLMProxyURL,
		Tools:    r.spec.ModelTools, ToolTokens: r.spec.ModelToolTokens,
		Headers: r.credentials.LLMHeaders, ExtraBody: r.credentials.LLMExtraBody,
	})
	provider, apiBase := currentMessageConfig(r.workCtx, r.spec.Provider, request.URL)
	buildErr := r.buildModelMessages(&request, provider, apiBase)
	observability.Stage("prepare_model_messages", time.Since(buildStarted))
	if err := buildErr; err != nil {
		return llm.Message{}, true, err
	}
	projection := modelMessages{messageOptions(provider, apiBase), r.buildModelMessages}
	llmCtx, finishLLM := e.Tracing.Start(r.workCtx, "llm.request", "llm.response", r.lookup.SessionID, r.claim.Request.RunID,
		map[string]any{"model": r.spec.Provider.Model, "message_count": len(request.Messages), "tool_count": len(request.Tools)})
	var deltaSeq uint64
	onDelta := func(delta llm.DeltaEvent) {
		if delta.Type == "llm:tool_call:arguments:delta" {
			return
		}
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
	llmCtx = context.WithValue(llmCtx, modelMessagesKey{}, projection)
	answer, err := r.sampleRoot(llmCtx, request, onDelta)
	const overflowMessage = "对话超出当前模型上下文上限，请精简内容或切换其他模型。"
	overflowFailure := ""
	traceClosed := false
	for recovery := 0; recovery < 3 && errors.Is(err, llm.ErrContextLengthExceeded) && r.workCtx.Err() == nil; recovery++ {
		if !traceClosed {
			finishLLM(map[string]any{"status": "context_overflow"})
			traceClosed = true
		}
		compactTip, compactErr := r.compact(r.branchTip, "forced_retry")
		if compactErr == nil {
			r.compactedThisRun = true
			if err = r.rehydrateAfterCompaction(compactTip); err != nil {
				return llm.Message{}, true, err
			}
			provider, apiBase := currentMessageConfig(r.workCtx, r.spec.Provider, request.URL)
			if err := r.buildModelMessages(&request, provider, apiBase); err != nil {
				return llm.Message{}, true, err
			}
			deltaSeq = 0
			_ = e.Redis.Publish(r.workCtx, runner.Event{SessionID: r.lookup.SessionID,
				Kind: "llm_reset", StepLogSeq: start.LogSeq})
			llmCtx, finishLLM = e.Tracing.Start(r.workCtx, "llm.request", "llm.response", r.lookup.SessionID, r.claim.Request.RunID,
				map[string]any{"model": r.spec.Provider.Model, "message_count": len(request.Messages), "tool_count": len(request.Tools)})
			traceClosed = false
			projection.options = messageOptions(provider, apiBase)
			llmCtx = context.WithValue(llmCtx, modelMessagesKey{}, projection)
			answer, err = r.sampleRoot(llmCtx, request, onDelta)
			if errors.Is(err, llm.ErrContextLengthExceeded) {
				overflowFailure = overflowMessage
			}
		} else {
			overflowFailure = overflowMessage
			if reason := compaction.FailureMessage(compactErr); reason != "" {
				overflowFailure = "对话超出当前模型上下文上限，且未能完成对话整理。" + reason
			}
			if !errors.Is(compactErr, compaction.ErrSkipped) && e.Logger != nil {
				e.Logger.Warn("forced compaction failed", "session_id", r.lookup.SessionID, "error_type", fmt.Sprintf("%T", compactErr))
			}
			if llm.IsNonRetryableProviderError(compactErr) {
				break
			}
		}
	}
	if !errors.Is(err, llm.ErrContextLengthExceeded) {
		overflowFailure = ""
	}
	if err == nil && strings.TrimSpace(answer.Content) == "" && len(answer.ToolCalls) == 0 {
		err = llm.ErrEmptyResponse
	}
	if errors.Is(err, llm.ErrSteered) {
		answer = llm.Message{}
		finishLLM(map[string]any{"status": "steered"})
		_ = e.Redis.Publish(r.ctx, runner.Event{SessionID: r.lookup.SessionID, Kind: "llm_reset", StepLogSeq: start.LogSeq})
		return answer, false, err
	}
	if err != nil {
		if r.workCtx.Err() == nil {
			r.modelFailed = true
			r.runStatus = "failed"
		}
		if !traceClosed {
			finishLLM(map[string]any{"status": "error"})
		}
		guidance := llm.SafeProviderErrorMessage(err)
		if overflowFailure != "" {
			guidance = overflowFailure
		}
		var partialErr error
		r.branchTip, partialErr = appendInterruptedAssistant(r.ctx, r.handle, "root", r.branchTip, boundary.TurnID, "", answer, r.workCtx.Err() != nil, guidance)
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

// Automatic persistence succeeds at most once per run, including the handback
// from a live model switch. Later growth, pending tools and disabled automatic
// compaction retain FitRequest as a request-local fallback. Provider-reported
// overflows still have their separate, bounded forced-retry path.
func (r *runState) buildModelMessages(request *llm.Request, provider serverapi.Provider, apiBase string) error {
	messages, err := prepareConversation(r.prompt, r.messages, provider, apiBase, r.e.Workspace, r.lookup.SessionID, r.imageCache)
	if err != nil {
		return err
	}
	request.Messages, request.PayloadImageRefs = messages, payloadImageRefs(r.lookup.SessionID, r.imageCache)
	return nil
}

func (r *runState) sampleRoot(ctx context.Context, request llm.Request, onDelta func(llm.DeltaEvent)) (llm.Message, error) {
	allowed := !r.compactedThisRun && len(r.pendingTools) == 0 && r.spec.CompactionRatio > 0 && r.spec.CompactionRatio < 1
	answer, err := r.sample(context.WithValue(ctx, persistentFitKey{}, allowed), request, onDelta)
	if !errors.Is(err, errNeedsPersistentCompaction) {
		return answer, err
	}
	tip, compactErr := r.compact(r.branchTip, "auto")
	if compactErr == nil {
		r.compactedThisRun = true
		if err := r.rehydrateAfterCompaction(tip); err != nil {
			return llm.Message{}, err
		}
		provider, apiBase := currentMessageConfig(ctx, r.spec.Provider, request.URL)
		if err := r.buildModelMessages(&request, provider, apiBase); err != nil {
			return llm.Message{}, err
		}
		ctx = context.WithValue(ctx, modelMessagesKey{}, modelMessages{messageOptions(provider, apiBase), r.buildModelMessages})
	} else if r.workCtx.Err() != nil {
		return llm.Message{}, r.workCtx.Err()
	} else if !errors.Is(compactErr, compaction.ErrSkipped) && r.e.Logger != nil {
		r.e.Logger.Warn("request budget compaction failed", "session_id", r.lookup.SessionID, "error_type", fmt.Sprintf("%T", compactErr))
	}
	// Fall back to Fit without another automatic compaction attempt in this call.
	return r.sample(context.WithValue(ctx, persistentFitKey{}, false), request, onDelta)
}
