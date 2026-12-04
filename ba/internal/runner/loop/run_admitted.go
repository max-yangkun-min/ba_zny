package loop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/compaction"
	contextprojection "github.com/blade-hq/blade-agent/ba/internal/runner/context"
	"github.com/blade-hq/blade-agent/ba/internal/runner/hooks"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
)

func (r *runState) prepareInput(inputCtx context.Context, content any) (any, error) {
	e := r.e

	var read func(context.Context, string) ([]byte, error)
	if reader, ok := r.tool.(interface {
		ReadInputAttachment(context.Context, string) ([]byte, error)
	}); ok {
		read = reader.ReadInputAttachment
	}
	return sessions.PrepareInputAttachments(inputCtx, e.Workspace, r.lookup.SessionID, content, read)
}

func (r *runState) startWatchers() {
	r.steers = make(chan steerNotice, 128)
	r.consumedSteers = map[string]bool{}
	r.toolWake = make(chan struct{}, 1)
	r.model = newLiveModel(r.e.Model, r.e.Server, r.lookup, r.spec, r.credentials)
	r.model.redis = r.e.Redis.Client
	if r.resuming || r.recovering || r.spec.StartReason != "user" {
		r.model.lastChecked = time.Time{}
	} else {
		r.model.lastChecked = r.preparedAt
	}
	r.ctx = context.WithValue(r.ctx, liveModelKey{}, r.model)
	r.ctx = context.WithValue(r.ctx, hookConfigKey{}, r.prepared.Configs)
	r.workCtx, r.cancelWork = context.WithCancel(r.ctx)
	r.watchCtx, r.cancelWatch = context.WithCancel(r.ctx)
	r.watchDone = make(chan struct{})
	r.stopWatchers = func() {
		r.cancelWatch()
		r.cancelWork()
		<-r.watchDone
	}
	r.activeHandle = r.handle
	modelDone := make(chan struct{})
	go func() { defer close(modelDone); r.model.watch(r.watchCtx) }()
	go func() {
		defer close(r.watchDone)
		defer func() { <-modelDone }()
		r.observedStop = r.activeHandle.WatchStop(r.watchCtx, r.claim.Request.RunID, r.compacting.Load, func() { r.stopRequested.Store(true); r.cancelWork() }, func(id string) {
			select {
			case r.steers <- steerNotice{id: id, at: time.Now()}:
			case <-r.watchCtx.Done():
			}
		})
	}()
}

func (r *runState) runManualCompaction() (bool, error) {
	if !r.resuming && r.claim.Request.Input != nil && r.claim.Request.Input.StartReason == "manual-compaction" {
		idle := r.claim.Request.EconomicalCompaction
		var compactErr error
		if idle {
			if r.spec.CompactionPreference != "economical" || !r.idleCompactionAllowed() {
				compactErr = compaction.ErrSkipped
			} else {
				_, compactErr = r.compactWithPolicy(r.spec.BranchTip, "auto", true)
			}
		} else {
			_, compactErr = r.compact(r.spec.BranchTip, "manual")
		}
		status, reason, guidance := "completed", "completed", ""
		if compactErr != nil {
			if errors.Is(compactErr, context.Canceled) && r.workCtx.Err() != nil {
				status, reason = "interrupted", "user_cancel"
			} else if errors.Is(compactErr, compaction.ErrSkipped) {
				status, reason = "failed", "compaction_skipped"
				if idle {
					status, reason = "completed", "compaction_skipped"
				}
			} else {
				status, reason = "failed", "compaction_error"
				guidance = compaction.FailureMessage(compactErr)
				if guidance == "" {
					guidance = "未能整理对话，请稍后重试。"
				}
			}
		}
		if r.workCtx.Err() != nil {
			_, _, err := r.handle.DrainRunCommands(r.ctx, r.claim.Request.RunID, r.spec.BranchTip, true)
			if err != nil {
				return true, err
			}
		}
		finished := r.handle
		r.handle = nil
		err := r.endOwned(r.ctx, finished, sessions.RunOutcome{Status: status, FinishReason: reason, Error: guidance, CompactionRun: true})
		if err == nil {
			r.runStatus = status
		}
		return true, err
	}

	return false, nil
}

func (r *runState) resumeOrPause() (bool, error) {
	e := r.e
	var err error
	var hookExecutor hooks.Executor
	if executor, ok := r.tool.(hooks.Executor); ok {
		hookExecutor = executor
	}
	hookConfigs := r.prepared.Configs
	if r.spec.Mode == "planning" {
		hookConfigs = nil
	}
	r.hookRunner = hooks.New(hookConfigs, hookExecutor)
	if r.spec.BranchTip != "" {
		r.history.ActiveBranch = r.spec.BranchTip
	}
	r.chatInput = r.claim.Request.Input
	if r.resuming {
		r.chatInput = nil
	}
	if r.recovering && r.recoveredChatStart().pending() {
		r.branchTip = r.history.ActiveBranch
		return false, nil
	}
	r.childContinuation = false
	if tip, result, resumed, resumeErr := func() (string, ToolResult, bool, error) {
		if r.resuming || r.spec.Mode == "planning" {
			return "", ToolResult{}, false, nil
		}
		return e.resumeChild(r.workCtx, r.handle, r.tool,
			r.claim.Request.RunID, lastRootMessageTip(r.history.ActiveBranchEntries()), r.history)
	}(); resumed {
		r.childContinuation = true
		if resumeErr != nil {
			r.modelFailed, r.runStatus = true, "failed"
			return true, resumeErr
		}
		if result.Interrupted {
			return true, errors.New("child execution state is unknown")
		}
		if result.Pause != nil {
			finished := r.handle
			r.handle = nil
			err := r.endOwned(r.ctx, finished, pausedOutcome(result.Pause))
			if err == nil {
				r.runStatus = "waiting_for_input"
			}
			return true, err
		}
		r.history, err = r.handle.MetadataHistory()
		if err != nil {
			return true, err
		}
		r.spec.BranchTip = tip
		if tip != "" {
			r.history.ActiveBranch = tip
		}
		r.chatInput = nil
	}
	if _, pendingPause, _, _, pending := pendingChild(r.history); pending > 0 {
		finished := r.handle
		r.handle = nil
		err := r.endOwned(r.ctx, finished, pausedOutcome(pendingPause.PauseToolData))
		if err == nil {
			r.runStatus = "waiting_for_input"
		}
		return true, err
	}
	if r.childContinuation {
		// A recovered run may have paused while its sibling was still active.
		// Resume that sibling only after every outstanding question is answered.
		if err := r.recoverChildren(true); err != nil {
			return true, err
		}
		if r.pendingPause != nil {
			finished := r.handle
			r.handle = nil
			return true, r.endOwned(r.ctx, finished, pausedOutcome(r.pendingPause))
		}
		r.history, err = r.handle.MetadataHistory()
		if err != nil {
			return true, err
		}
		r.spec.BranchTip = r.history.ActiveBranch
	}
	if r.spec.BranchTip != "" {
		r.history.ActiveBranch = r.spec.BranchTip
	}
	r.branchTip = r.history.ActiveBranch

	return false, nil
}

func (r *runState) projectTurnContext() error {
	contextRecords, err := contextprojection.Project(r.atomsWithPlan(r.history), r.history)
	if err != nil {
		return err
	}
	for _, record := range contextRecords {
		record.ParentID = r.branchTip
		written, err := r.handle.Append(r.ctx, record)
		if err != nil {
			return err
		}
		r.branchTip = written.ID
		r.history.Entries = append(r.history.Entries, written)
		r.history.ActiveBranch = written.ID
	}
	return nil
}

func (r *runState) refreshTurnContext() error {
	lookup := r.lookup
	lookup.Section, lookup.Resume, lookup.EffectiveMode = "context", true, r.spec.Mode
	lookup.IncludeSubagentRoster = r.spec.Mode != "planning" && r.spec.ToolNames["spawn_agent"] == "builtin:spawn_agent"
	fresh, err := r.e.Server.PrepareRun(r.workCtx, lookup)
	if err != nil {
		return err
	}
	r.atoms = preserveApplicationContext(fresh.Atoms, r.atoms)
	return nil
}

func (r *runState) writeTurnInput() (bool, error) {
	started := time.Now()
	defer func() { observability.Stage("write_turn_input", time.Since(started)) }()
	var err error
	startHookEnabled := !r.childContinuation && r.chatStartDigest() != ""
	deferContext := startHookEnabled
	if r.recovering {
		gate := r.recoveredChatStart()
		if gate.interrupted() {
			return true, r.failChatStart("chat_start_interrupted", "上次 ChatStart 钩子执行中断")
		}
		if gate.pending() && !gate.passed {
			_, executable := r.tool.(hooks.Executor)
			if !executable || r.hookRunner.ChatStartDigest() != gate.digest {
				return true, r.failChatStart("chat_start_rules_unavailable", "原 ChatStart 钩子规则无法执行")
			}
			startHookEnabled = true
		}
		deferContext = gate.pending()
	}
	whatif := !r.resuming && r.claim.Request.Input != nil &&
		len(r.claim.Request.Input.WhatIf) > 0 && string(r.claim.Request.Input.WhatIf) != "null"
	if r.childContinuation || (whatif && !deferContext) {
		if err := r.refreshTurnContext(); err != nil {
			return true, err
		}
	}
	// Recovery starts with the frozen run input. Reapply supplements already
	// committed by this run before projecting or rehydrating its context.
	for _, entry := range r.history.ActiveBranchEntries() {
		var runID, commandID string
		_ = json.Unmarshal(entry.Extra["run_id"], &runID)
		_ = json.Unmarshal(entry.Extra["command_id"], &commandID)
		if entry.Kind == "message" && runID == r.claim.Request.RunID && commandID != "" {
			r.rememberSupplementAttachments(entry)
		}
	}
	// Compaction can hide the consumed input node without changing its tool ownership.
	for _, entry := range r.history.Entries {
		var runID, commandID string
		_ = json.Unmarshal(entry.Extra["run_id"], &runID)
		_ = json.Unmarshal(entry.Extra["command_id"], &commandID)
		if entry.Kind == "message" && runID == r.claim.Request.RunID && commandID != "" {
			r.adoptInputIdentity(entry)
		}
	}
	var turnRecords []sessions.Entry
	if !deferContext {
		turnRecords, err = contextprojection.Project(r.atomsWithPlan(r.history), r.history)
		if err != nil {
			return true, err
		}
		tip := r.branchTip
		for i := range turnRecords {
			turnRecords[i].ParentID = tip
			tip = turnRecords[i].ID
		}
	}
	if input := r.chatInput; input != nil && len(input.Message) > 0 && string(input.Message) != "null" {
		alreadyWritten := false
		for _, entry := range r.history.Entries {
			var id string
			_ = json.Unmarshal(entry.Extra["input_run_id"], &id)
			if entry.Kind == "message" && id == r.claim.Request.RunID {
				alreadyWritten = true
				break
			}
		}
		if input.ClientRequestID != "" {
			for _, entry := range r.history.ActiveBranchEntries() {
				var id string
				_ = json.Unmarshal(entry.Extra["client_request_id"], &id)
				if entry.Kind == "message" && id == input.ClientRequestID {
					alreadyWritten = true
					break
				}
			}
		}
		if !alreadyWritten && input.CommandID != "" {
			for _, entry := range r.history.ActiveBranchEntries() {
				var commandID string
				_ = json.Unmarshal(entry.Extra["command_id"], &commandID)
				if entry.Kind != "message" || entry.LoopName != "root" || commandID != input.CommandID {
					continue
				}
				var message struct {
					Role string `json:"role"`
				}
				if json.Unmarshal(entry.Message, &message) == nil && message.Role == "user" {
					alreadyWritten = true
					break
				}
			}
		}
		if !alreadyWritten {
			var runtimeContent any
			if err := json.Unmarshal(input.Message, &runtimeContent); err != nil {
				return true, fmt.Errorf("invalid run input message: %w", err)
			}
			originalContent := runtimeContent
			runtimeContent, err = r.prepareInput(r.workCtx, runtimeContent)
			if err != nil {
				return true, err
			}
			displayContent := runtimeContent
			if len(input.DisplayMessage) > 0 && string(input.DisplayMessage) != "null" {
				var originalDisplay any
				if err := json.Unmarshal(input.DisplayMessage, &originalDisplay); err != nil {
					return true, fmt.Errorf("invalid run display message: %w", err)
				}
				if !reflect.DeepEqual(originalDisplay, originalContent) {
					displayContent, err = r.prepareInput(r.workCtx, originalDisplay)
					if err != nil {
						return true, err
					}
				}
			}
			message := map[string]any{"role": "user", "content": displayContent, "_display_content": displayContent}
			if len(r.spec.ContextAttachments) > 0 && string(r.spec.ContextAttachments) != "null" {
				message["context_attachments"] = r.spec.ContextAttachments
			}
			if len(r.spec.Refs) > 0 {
				message["refs"] = r.spec.Refs
			}
			refs := r.spec.TopicAssetRefs
			if len(refs) == 0 {
				refs = input.TopicAssetRefs
			}
			if len(refs) > 0 && string(refs) != "null" {
				message["topic_asset_refs"] = refs
			}
			if !reflect.DeepEqual(runtimeContent, displayContent) {
				message["_runtime_content"] = runtimeContent
			}
			raw, err := json.Marshal(message)
			if err != nil {
				return true, err
			}
			entry := sessions.Entry{Kind: "message", ID: newID("msg"), ParentID: r.branchTip,
				LoopName: "root", Timestamp: time.Now().UTC().Format("2006-01-02T15:04:05.000000+00:00"), Message: raw}
			if input.ClientRequestID != "" {
				requestID, _ := json.Marshal(input.ClientRequestID)
				entry.Extra = map[string]json.RawMessage{"client_request_id": requestID}
			}
			if input.CommandID != "" {
				if entry.Extra == nil {
					entry.Extra = map[string]json.RawMessage{}
				}
				entry.Extra["command_id"], _ = json.Marshal(input.CommandID)
			}
			if entry.Extra == nil {
				entry.Extra = map[string]json.RawMessage{}
			}
			entry.Extra["input_run_id"], _ = json.Marshal(r.claim.Request.RunID)
			input.InputSource.WriteTo(entry.Extra)
			var original map[string]json.RawMessage
			_ = json.Unmarshal(r.lookup.Input, &original)
			if sources, present := original["context_sources"]; present {
				entry.Extra["context_sources"] = sources
			}
			receivedAt := input.ReceivedAt
			if receivedAt == "" {
				receivedAt = r.spec.ReceivedAt
			}
			if receivedAt == "" {
				receivedAt = entry.Timestamp
			}
			if receivedAt != "" {
				entry.Extra["received_at"], _ = json.Marshal(receivedAt)
			}
			timeZone := input.TimeZone
			if timeZone == "" {
				timeZone = r.spec.TimeZone
			}
			if timeZone != "" {
				entry.Extra["time_zone"], _ = json.Marshal(timeZone)
			}
			inputKind := input.InputKind
			if inputKind == "" {
				inputKind = r.spec.InputKind
			}
			if inputKind != "" {
				entry.Extra["input_kind"], _ = json.Marshal(inputKind)
			}
			if len(turnRecords) > 0 {
				entry.ParentID = turnRecords[len(turnRecords)-1].ID
			}
			turnRecords = append(turnRecords, entry)
		}
	}
	if len(turnRecords) > 0 {
		written, err := r.handle.AppendBatch(r.ctx, turnRecords)
		if err != nil {
			return true, err
		}
		r.branchTip = written[len(written)-1].ID
		r.history.Entries = append(r.history.Entries, written...)
		r.history.ActiveBranch = r.branchTip
	}
	r.messages, err = r.readModelHistory(r.history)
	if err != nil {
		return true, err
	}
	if len(r.messages) == 0 {
		if len(r.spec.Message) == 0 || string(r.spec.Message) == "null" {
			return true, errors.New("run has no user message")
		}
		var content any
		if json.Unmarshal(r.spec.Message, &content) != nil {
			return true, errors.New("run has invalid user message")
		}
		r.messages = append(r.messages, map[string]any{"role": "user", "content": content})
	}
	if startHookEnabled {
		var content any
		activeEntries := r.history.ActiveBranchEntries()
		for index := len(activeEntries) - 1; index >= 0; index-- {
			entry := activeEntries[index]
			if entry.Kind != "message" || entry.LoopName != "root" {
				continue
			}
			var inputRun, requestID string
			_ = json.Unmarshal(entry.Extra["input_run_id"], &inputRun)
			_ = json.Unmarshal(entry.Extra["client_request_id"], &requestID)
			if inputRun != r.claim.Request.RunID && (r.chatInput == nil || requestID == "" || requestID != r.chatInput.ClientRequestID) {
				continue
			}
			selected := []sessions.Entry{entry}
			if err := r.handle.MaterializeEntries(r.ctx, selected); err != nil {
				return true, err
			}
			var message map[string]any
			if json.Unmarshal(selected[0].Message, &message) == nil && message["role"] == "user" {
				content = message["content"]
				if runtimeContent, ok := message["_runtime_content"]; ok {
					content = runtimeContent
				}
				break
			}
		}
		if content == nil && len(r.spec.Message) != 0 {
			_ = json.Unmarshal(r.spec.Message, &content)
		}
		if err := r.markChatStart("chat_start_started"); err != nil {
			return true, err
		}
		startHook := r.hookRunner.Run(r.workCtx, hooks.Event{Name: "ChatStart", SessionID: r.lookup.SessionID, Message: messageText(content)})
		if startHook.Canceled || r.runCancelled() {
			return true, context.Canceled
		}
		if startHook.Err != nil {
			return true, r.failChatStart("chat_start_hook_failed", startHook.Err.Error())
		}
		if startHook.Decision == "deny" {
			reason := startHook.Reason
			if reason == "" {
				reason = "本条消息被 ChatStart hook 拒绝"
			}
			if _, err := appendMessage(r.ctx, r.handle, r.branchTip, map[string]any{"role": "assistant", "content": reason}); err != nil {
				return true, err
			}
			finished := r.handle
			r.handle = nil
			outcome := sessions.RunOutcome{Status: "completed", FinishReason: "chat_start_denied"}
			if r.headless {
				outcome.Status = "failed"
				outcome.StructuredResult = headlessEndResult(reason, r.outputSchema, "")
			}
			err := r.endOwned(r.ctx, finished, outcome)
			if err == nil {
				r.runStatus = outcome.Status
			}
			return true, err
		}
		if err := r.markChatStart("chat_start_passed"); err != nil {
			return true, err
		}
	}
	if deferContext {
		if err := r.refreshTurnContext(); err != nil {
			if r.runCancelled() {
				return true, err
			}
			return true, errors.Join(err, r.failChatStart("chat_start_context_failed", "ChatStart 钩子执行后的上下文刷新失败"))
		}
		if err := r.projectTurnContext(); err != nil {
			return true, err
		}
		if err := r.markChatStart("chat_start_ready"); err != nil {
			return true, err
		}
		r.messages, err = r.readModelHistory(r.history)
		if err != nil {
			return true, err
		}
	}
	r.prompt = r.spec.SystemPrompt
	r.maxTurns = r.spec.MaxTurns
	r.imageCache = map[string]string{}
	r.noToolRetries = 0
	r.compactedThisRun = false
	r.lastOutput = ""
	if r.maxTurns < 1 {
		r.maxTurns = 300
	}

	return false, nil
}
