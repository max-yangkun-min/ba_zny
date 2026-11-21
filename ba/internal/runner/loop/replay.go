package loop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path"
	"slices"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/plan"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func (e *Engine) runReplay(ctx context.Context, claim runner.PendingRun) error {
	if e.draining.Load() {
		return &PreclaimError{Err: errDraining}
	}
	lookup := serverapi.Lookup{SessionID: claim.Request.SessionID, UserID: claim.Request.UserID}
	if err := e.Server.ValidateSession(ctx, lookup); err != nil {
		return &PreclaimError{Err: err}
	}
	if e.Replay == nil {
		return &PermanentError{Err: errors.New("replay store is unavailable")}
	}
	raw, err := e.Replay.ReplayState(ctx, lookup, nil)
	if err != nil {
		return &PreclaimError{Err: err}
	}
	var state sessions.ReplayState
	if len(raw) != 0 {
		if err := json.Unmarshal(raw, &state); err != nil {
			return &PermanentError{Err: err}
		}
	}
	if state.Mode == "" || state.Mode == "executing" || state.Mode == "planning" {
		state.Mode = "sandbox_files_only"
	}
	spec, _ := json.Marshal(map[string]any{"session_id": lookup.SessionID, "user_id": lookup.UserID, "start_reason": "replay", "headless": claim.Request.Input.Headless, "client_request_id": claim.Request.Input.ClientRequestID, "message": claim.Request.Input.Message})
	limit := e.sessionLimit(lookup.UserID)
	owned, err := e.Redis.StartClaim(ctx, e.Workspace, e.RunnerID, limit, claim, spec)
	if err != nil || owned == nil {
		return err
	}
	work, cancel := context.WithCancel(ctx)
	defer cancel()
	watchCtx, stopWatch := context.WithCancel(context.WithoutCancel(ctx))
	watchDone := make(chan *runner.PendingCommand, 1)
	go func() { watchDone <- owned.WatchStop(watchCtx, claim.Request.RunID, nil, cancel) }()
	renewDone := make(chan struct{})
	go func() {
		defer close(renewDone)
		tick := time.NewTicker(10 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-watchCtx.Done():
				return
			case <-tick.C:
				_ = e.Redis.Heartbeat(watchCtx, e.RunnerID)
				if owned.Renew(watchCtx, limit) != nil {
					cancel()
					return
				}
			}
		}
	}()
	input := claim.Request.Input
	replayErr := func() (err error) {
		defer func() {
			if recovered := recover(); recovered != nil {
				err = errors.New("replay execution interrupted")
			}
		}()
		return e.playRecordedHistory(work, lookup, input, owned, state, claim.Request.RunID)
	}()
	stopWatch()
	observed := <-watchDone
	<-renewDone
	endCtx := context.WithoutCancel(ctx)
	if observed != nil {
		replayErr = errors.Join(replayErr, owned.RecordObservedStop(endCtx, *observed))
	}
	status, reason := "completed", "completed"
	if work.Err() != nil {
		status, reason = "interrupted", "interrupted"
		if observed != nil {
			reason = "user_stop"
		}
	} else if replayErr != nil {
		status, reason = "failed", "replay_error"
	}
	outcome := sessions.RunOutcome{Status: status, FinishReason: reason}
	if replayErr != nil {
		outcome.Error = replayErr.Error()
	}
	return errors.Join(replayErr, owned.EndWithOutcome(endCtx, outcome))
}

func (e *Engine) playRecordedHistory(ctx context.Context, lookup serverapi.Lookup, input *runner.ChatInput, owned *runner.RunHandle, state sessions.ReplayState, runID string) error {
	if state.Status != "replay" || state.NextSourceEntryID == nil {
		return errors.New("replay has no pending turn")
	}
	if state.SourceSessionID == lookup.SessionID {
		return errors.New("replay source cannot be the target session")
	}
	if !state.Imported {
		if _, err := e.Replay.ReplayState(ctx, serverapi.Lookup{SessionID: state.SourceSessionID, UserID: lookup.UserID}, nil); err != nil {
			return err
		}
	}
	sourceWorkspace := sessions.ReplaySourceWorkspace(e.Workspace, lookup.SessionID, state)
	source, err := sessions.ReadRootHistoryAt(sourceWorkspace, state.SourceSessionID)
	if err != nil {
		return err
	}
	if state.SourceBranchTip != "" {
		source.ActiveBranch = state.SourceBranchTip
	}
	turn, found := source.ReplaySlice(*state.NextSourceEntryID)
	if !found || !sessions.ReplayInputMatches(input.Message, turn.Input) {
		return errors.New("replay input no longer matches the recorded turn")
	}
	target, err := owned.History()
	if err != nil {
		return err
	}
	tip := target.ActiveBranch
	var boundary uint64
	if len(target.Entries) > 0 {
		boundary = target.Entries[len(target.Entries)-1].LogSeq
	}
	cursor, _ := json.Marshal(turn.ID)
	for _, entry := range target.ActiveBranchEntries() {
		if string(entry.Extra["replay_source_entry_id"]) == string(cursor) {
			return errors.New("该录制步骤已开始，不能自动重跑")
		}
	}
	userMessage := map[string]any{"role": "user", "content": input.Message}
	for name, value := range map[string]json.RawMessage{
		"context_attachments": input.ContextAttachments, "refs": input.Refs, "topic_asset_refs": input.TopicAssetRefs,
	} {
		if len(value) > 0 {
			userMessage[name] = value
		}
	}
	message, err := json.Marshal(userMessage)
	if err != nil {
		return err
	}
	requestID, _ := json.Marshal(input.ClientRequestID)
	receivedAt, _ := json.Marshal(input.ReceivedAt)
	timeZone, _ := json.Marshal(input.TimeZone)
	user := sessions.Entry{Kind: "message", ID: newID("user"), ParentID: tip, LoopName: "root", Message: message,
		Extra: map[string]json.RawMessage{"client_request_id": requestID, "received_at": receivedAt, "time_zone": timeZone, "replay_source_entry_id": cursor}}
	filtered := make(map[string]sessions.Entry)
	for _, entry := range turn.WithoutFailedTools() {
		filtered[entry.ID] = entry
	}
	batch := []sessions.Entry{user}
	var tool Tool
	var files execution.Environment
	var before, after map[string]string
	var recording *os.Root
	sourceCWD := path.Join("/root/智能助手工作空间", state.SourceSessionID)
	if state.Mode == "sandbox_files_only" {
		recording, err = sessions.OpenReplayFiles(sourceWorkspace, state.SourceSessionID)
		if err != nil {
			return err
		}
		defer recording.Close()
		after, err = sessions.LoadReplaySnapshot(recording, turn.ID, true)
		if err == nil {
			before, err = sessions.LoadReplaySnapshot(recording, turn.ID, false)
			if err != nil {
				return err
			}
		} else if !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		if after == nil {
			for _, entry := range source.ActiveBranchEntries() {
				if entry.ID == turn.ID {
					break
				}
				sourceCWD = recordedReplayCWD(entry, sourceCWD)
			}
		}
	}
	openFiles := func() error {
		if files != nil {
			return nil
		}
		api, ok := e.Server.(*serverapi.Client)
		if !ok {
			return errors.New("sandbox replay files are unavailable")
		}
		files, err = execution.Open(serverapi.RunSpec{SessionID: lookup.SessionID, UserID: lookup.UserID,
			SandboxServiceSpec: &serverapi.SandboxServiceSpec{UserID: lookup.UserID}}, api)
		return err
	}
	defer func() {
		if files != nil {
			_ = files.Close()
		}
	}()
	var spec serverapi.RunSpec
	if state.Mode == "live_tools" {
		if e.NewTools == nil {
			return errors.New("replay tools are not available")
		}
		lookup.Input, _ = json.Marshal(input)
		prepared, err := e.Server.PrepareRun(ctx, lookup)
		if err != nil {
			return err
		}
		spec = prepared.Spec
		spec.StartReason = "replay"
		tool, err = e.NewTools(ctx, spec, prepared.Credential, prepared.Env)
		if err != nil {
			return err
		}
		defer tool.Close()
		ctx = llm.WithCallIdentity(ctx, llm.CallIdentity{SessionID: lookup.SessionID, UserID: lookup.UserID,
			RunID: runID, RequestID: input.ClientRequestID, LoopName: "root"})
	}
	calls := make(map[string]llm.ToolCall)
	pendingUI := make(map[string][]json.RawMessage)
	assistantIDs := make(map[string]string)
	useRecording := false
	tip = user.ID
	for _, entry := range turn.Entries {
		if err := ctx.Err(); err != nil {
			return err
		}
		replayID := newID("replay")
		if state.Mode == "sandbox_files_only" && after == nil {
			sourceCWD = recordedReplayCWD(entry, sourceCWD)
		}
		var afterAppend func() error
		switch entry.Kind {
		case "", "message":
			var recorded map[string]json.RawMessage
			if json.Unmarshal(entry.Message, &recorded) != nil {
				continue
			}
			if string(recorded["role"]) == `"user"` {
				var notice sessions.InputSource
				if json.Unmarshal(entry.Extra["input_source"], &notice) == nil && notice.Kind == "subagent" {
					if _, err := owned.AppendBatch(ctx, batch); err != nil {
						return err
					}
					batch = batch[:0]
					childID, err := e.projectReplayChild(ctx, lookup, sourceWorkspace, notice.SessionID, notice.ExecutionID)
					if err != nil {
						return err
					}
					if childID != "" {
						notice.SessionID, notice.ExecutionID, notice.RequestID = childID, "", ""
						notice.EventID = replayID
						noticeEntry := sessions.Entry{ID: replayID, Kind: "message", ParentID: tip, LoopName: "root",
							Message: entry.Message, Extra: map[string]json.RawMessage{"input_kind": json.RawMessage(`"system"`)}}
						notice.WriteTo(noticeEntry.Extra)
						batch = append(batch, noticeEntry)
						tip = noticeEntry.ID
					}
				}
			}
			if role := string(recorded["role"]); role != `"assistant"` && role != `"tool"` {
				continue
			}
			if string(recorded["role"]) == `"assistant"` {
				clear(calls)
				clear(pendingUI)
				raw, err := e.Replay.ReplayState(ctx, lookup, nil)
				if err != nil {
					return err
				}
				var settings sessions.ReplayState
				if err := json.Unmarshal(raw, &settings); err != nil {
					return err
				}
				state.HideFailedTools = settings.HideFailedTools
			}
			if state.HideFailedTools {
				visible, ok := filtered[entry.ID]
				if !ok {
					continue
				}
				if err := json.Unmarshal(visible.Message, &recorded); err != nil {
					return err
				}
			}
			if string(recorded["role"]) == `"assistant"` {
				assistantIDs[entry.ID] = replayID
				if err := e.playReplayText(ctx, lookup, runID, replayID, boundary, recorded["content"]); err != nil {
					return err
				}
				var registered []llm.ToolCall
				_ = json.Unmarshal(recorded["tool_calls"], &registered)
				for index, call := range registered {
					if tool != nil && !useRecording {
						remapReplayToolPath(&call, resolveToolName(spec.ToolNames, call.Function.Name), state.SourceSessionID, spec.WorkspaceRoot)
						registered[index] = call
					}
					calls[call.ID] = call
				}
				if len(registered) > 0 && tool != nil && !useRecording {
					recorded["tool_calls"], _ = json.Marshal(registered)
				}
			}
			if string(recorded["role"]) == `"tool"` {
				var callID string
				_ = json.Unmarshal(recorded["tool_call_id"], &callID)
				if call, ok := calls[callID]; ok && string(recorded["_error"]) != "true" {
					name := strings.TrimPrefix(call.Function.Name, "builtin:")
					if name == "wait" {
						afterAppend = func() error {
							return e.playReplayChildResult(ctx, lookup, sourceWorkspace, recorded, name)
						}
					} else if err := e.playReplayChildResult(ctx, lookup, sourceWorkspace, recorded, name); err != nil {
						return err
					}
				}
				if call, ok := calls[callID]; ok {
					if state.Mode == "sandbox_files_only" && after == nil && string(recorded["_error"]) != "true" && string(recorded["_result_unknown"]) != "true" {
						filename, data, ok := recordedReplayWrite(state.SourceSessionID, sourceCWD, call)
						if ok {
							if err := openFiles(); err != nil {
								return err
							}
							root := path.Join("/root/智能助手工作空间", lookup.SessionID)
							if err := files.WriteWorkspaceFile(ctx, path.Join(root, filename), root, data); err != nil {
								return err
							}
						}
					}
				}
				if call, ok := calls[callID]; ok && tool != nil && !useRecording {
					delete(calls, callID)
					name := resolveToolName(spec.ToolNames, call.Function.Name)
					switch {
					case serverapi.IsSubagentTool(name), serverapi.IsSubagentTool("builtin:" + strings.TrimPrefix(call.Function.Name, "builtin:")), name == plan.SetTool, name == plan.MarkTool,
						name == "fork:Agent", name == "builtin:AskUserQuestion", name == "AskUserQuestion":
					default:
						if _, err := owned.AppendBatch(ctx, batch); err != nil {
							return err
						}
						batch = batch[:0]
						tip, useRecording, err = e.runReplayTool(ctx, lookup, owned, tool, tip, name, call, recorded["content"], state.HideFailedTools)
						if err != nil {
							return err
						}
						if !useRecording {
							continue
						}
						calls[callID] = call
						for _, data := range pendingUI[callID] {
							presentation := sessions.Entry{ID: newID("replay"), Kind: "tool_ui", ParentID: tip, LoopName: "root",
								Extra: map[string]json.RawMessage{"data": data}}
							batch = append(batch, presentation)
							tip = presentation.ID
						}
					}
				}
			}
			clean := make(map[string]json.RawMessage)
			for _, field := range []string{"role", "content", "tool_calls", "tool_call_id", "name", "_error", "_result_unknown", "_duration_ms", "replayed_fallback"} {
				if value := recorded[field]; len(value) != 0 {
					clean[field] = value
				}
			}
			if useRecording && string(clean["role"]) == `"tool"` {
				clean["replayed_fallback"] = json.RawMessage("true")
			}
			body, err := json.Marshal(clean)
			if err != nil {
				return err
			}
			if err := sessions.CopyReplayMessageImages(sourceWorkspace, state.SourceSessionID, e.Workspace, lookup.SessionID, body); err != nil {
				return err
			}
			entry = sessions.Entry{Kind: "message", Message: body}
		case "plan_update", "ask_user_answer":
			entry = sessions.Entry{Kind: entry.Kind, Extra: map[string]json.RawMessage{"data": entry.Extra["data"]}}
		case "tool_ui":
			data := entry.Extra["data"]
			var card struct {
				CallID string `json:"tool_call_id"`
			}
			if json.Unmarshal(data, &card) != nil || calls[card.CallID].ID == "" {
				continue
			}
			if tool != nil && !useRecording {
				pendingUI[card.CallID] = append(pendingUI[card.CallID], data)
				continue
			}
			entry = sessions.Entry{Kind: entry.Kind, Extra: map[string]json.RawMessage{"data": data}}
		default:
			continue
		}
		entry.ID, entry.ParentID, entry.LoopName = replayID, tip, "root"
		batch = append(batch, entry)
		tip = entry.ID
		if afterAppend != nil {
			if _, err := owned.AppendBatch(ctx, batch); err != nil {
				return err
			}
			batch = batch[:0]
			if err := afterAppend(); err != nil {
				return err
			}
		}
	}
	if after != nil && (len(before) > 0 || len(after) > 0) {
		if err := openFiles(); err != nil {
			return err
		}
		root := path.Join("/root/智能助手工作空间", lookup.SessionID)
		for _, name := range slices.Sorted(maps.Keys(before)) {
			if _, exists := after[name]; !exists {
				if err := execution.RemoveWorkspaceFile(ctx, files, path.Join(root, name), root); err != nil {
					return err
				}
			}
		}
		first, _ := source.ReplaySlice("")
		for _, name := range slices.Sorted(maps.Keys(after)) {
			digest := after[name]
			if turn.ID != first.ID && before[name] == digest {
				continue
			}
			data, err := sessions.ReplayFileBytes(recording, digest)
			if err != nil {
				return err
			}
			if err := files.WriteWorkspaceFile(ctx, path.Join(root, name), root, data); err != nil {
				return err
			}
		}
	}
	if files != nil {
		payload, _ := json.Marshal(map[string]any{"session_id": lookup.SessionID})
		_ = e.Redis.Publish(ctx, runner.Event{SessionID: lookup.SessionID, Kind: "workspace:changed", Payload: payload})
	}
	listed := make(map[string][]execution.FileEntry)
	root := path.Join("/root/智能助手工作空间", lookup.SessionID)
	for _, entry := range source.Entries {
		if entry.Kind != "post_chat_followup" {
			continue
		}
		var followup struct {
			AssistantID string `json:"assistant_entry_id"`
			ConsoleCWD  string `json:"console_cwd"`
			Artifacts   []struct {
				Kind   string `json:"kind"`
				Target string `json:"target"`
				Label  string `json:"label"`
			} `json:"final_artifacts"`
		}
		if json.Unmarshal(entry.Extra["data"], &followup) != nil || assistantIDs[followup.AssistantID] == "" {
			continue
		}
		artifacts := followup.Artifacts[:0]
		for _, artifact := range followup.Artifacts {
			if artifact.Kind != "file" {
				continue
			}
			name := artifact.Target
			if path.IsAbs(name) && path.IsAbs(followup.ConsoleCWD) {
				name = strings.TrimPrefix(name, strings.TrimSuffix(followup.ConsoleCWD, "/")+"/")
			}
			if !sessions.ValidReplayFilePath(name) || openFiles() != nil {
				continue
			}
			dir := path.Dir(name)
			items, ok := listed[dir]
			if !ok {
				items, _ = execution.ListWorkspaceFiles(ctx, files, path.Join(root, dir), root)
				listed[dir] = items
			}
			if slices.ContainsFunc(items, func(item execution.FileEntry) bool { return !item.IsDir && item.Name == path.Base(name) }) {
				artifact.Target = name
				artifacts = append(artifacts, artifact)
			}
		}
		if len(artifacts) > 0 {
			data, _ := json.Marshal(map[string]any{"assistant_entry_id": assistantIDs[followup.AssistantID], "final_artifacts": artifacts})
			batch = append(batch, sessions.Entry{ID: newID("replay"), Kind: "post_chat_followup", LoopName: "root",
				Extra: map[string]json.RawMessage{"data": data}})
		}
	}
	if _, err := owned.AppendBatch(ctx, batch); err != nil {
		return err
	}
	var hint string
	if turn.Next != nil {
		next, _ := source.ReplaySlice(*turn.Next)
		hint = next.InputHint()
	}
	return e.updateReplayState(context.WithoutCancel(ctx), lookup, map[string]any{"next_source_entry_id": turn.Next, "next_input_hint": hint})
}

func remapReplayToolPath(call *llm.ToolCall, name, sourceID, targetRoot string) {
	if targetRoot == "" {
		return
	}
	var key string
	switch name {
	case "Read", "Write", "Edit", "builtin:Read", "builtin:Write", "builtin:Edit":
		key = "file_path"
	case "Ls", "Grep", "CD", "builtin:Ls", "builtin:Grep", "workspace:CD":
		key = "path"
	case "Bash", "BgBash", "bash:Bash", "bash:BgBash", "builtin:Bash", "builtin:BgBash":
		key = "cwd"
	default:
		return
	}
	var args map[string]json.RawMessage
	if json.Unmarshal([]byte(call.Function.Arguments), &args) != nil {
		return
	}
	var value string
	if json.Unmarshal(args[key], &value) != nil {
		return
	}
	root := path.Join("/root/智能助手工作空间", sourceID)
	if value != root && !strings.HasPrefix(value, root+"/") {
		return
	}
	clean := path.Clean(value)
	if clean != root && !strings.HasPrefix(clean, root+"/") {
		return
	}
	args[key], _ = json.Marshal(targetRoot + strings.TrimPrefix(clean, root))
	converted, err := json.Marshal(args)
	if err == nil {
		call.Function.Arguments = string(converted)
	}
}

func (e *Engine) runReplayTool(ctx context.Context, lookup serverapi.Lookup, owned *runner.RunHandle, tool Tool,
	tip, name string, call llm.ToolCall, recordedOutput json.RawMessage, hideFailure bool,
) (string, bool, error) {
	args, parseErr := parseToolArguments(call.Function.Arguments)
	var failureID string
	defer func() {
		if failureID != "" {
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
			defer cancel()
			_ = e.updateReplayState(cleanup, lookup, map[string]any{"tool_failure": nil, "tool_action": nil})
		}
	}()
	for {
		if err := ctx.Err(); err != nil {
			return tip, false, err
		}
		result := ToolResult{IsError: true, Output: "当前会话未提供此工具"}
		switch {
		case parseErr != nil:
			result.Output = "录制的工具参数无效"
		case name != "":
			result = tool.Call(ctx, "root", name, call.ID, args)
		}
		unknown := result.Interrupted || ctx.Err() != nil
		failed := result.IsError || unknown || result.Canceled
		resultCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		var err error
		tip, err = commitToolRecords(resultCtx, owned, tool, e.Server, lookup, "root", tip, &result)
		if err == nil && (!failed || !hideFailure) {
			record := toolResultMessage(call.ID, name, result)
			if recorded := sessions.ExchangeInputText(recordedOutput); recorded != "" && recorded != result.Output {
				view := []rune(recorded)
				if len(view) > 16000 {
					recorded = string(view[:16000]) + "…"
				}
				record["replay_recorded_result"] = recorded
			}
			if failed {
				record["_error"] = true
				record["replay_attempt"] = true
			}
			if unknown {
				record["_result_unknown"] = true
			}
			presentation := toolResultPresentation(record, result)
			var written sessions.Entry
			written, err = appendMessage(resultCtx, owned, tip, record)
			if err == nil {
				tip, err = appendToolPresentation(resultCtx, owned, "root", written.ID, presentation)
			}
		}
		cancel()
		if err != nil || !failed {
			return tip, false, err
		}
		if unknown || result.Canceled {
			return tip, false, errors.New("工具执行未确认，不能重试该步骤")
		}
		failureID = newID("replay-failure")
		if err := e.updateReplayState(ctx, lookup, map[string]any{
			"tool_failure": map[string]string{"id": failureID, "tool": call.Function.Name},
			"tool_action":  nil,
		}); err != nil {
			return tip, false, err
		}
		action, err := e.waitReplayToolAction(ctx, lookup, failureID)
		if err != nil {
			return tip, false, err
		}
		switch action {
		case "skip":
			return tip, true, nil
		case "retry":
			if err := e.updateReplayState(ctx, lookup, map[string]any{"tool_failure": nil, "tool_action": nil}); err != nil {
				return tip, false, err
			}
		default:
			return tip, false, errors.New("演示者终止了工具回放")
		}
	}
}

func (e *Engine) waitReplayToolAction(ctx context.Context, lookup serverapi.Lookup, failureID string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	tick := time.NewTicker(300 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-tick.C:
			raw, err := e.Replay.ReplayState(ctx, lookup, nil)
			if err != nil {
				return "", err
			}
			var state struct {
				Action struct {
					ID     string `json:"id"`
					Choice string `json:"choice"`
				} `json:"tool_action"`
			}
			if err := json.Unmarshal(raw, &state); err != nil {
				return "", err
			}
			if state.Action.ID == failureID {
				return state.Action.Choice, nil
			}
		}
	}
}

func (e *Engine) playReplayChildResult(ctx context.Context, lookup serverapi.Lookup, sourceWorkspace string, message map[string]json.RawMessage, name string) error {
	name = strings.TrimPrefix(name, "builtin:")
	if name != "spawn_agent" && name != "send_message" && name != "interrupt_agent" && name != "wait" {
		return nil
	}
	var content string
	if json.Unmarshal(message["content"], &content) != nil {
		return nil
	}
	var result map[string]json.RawMessage
	if json.Unmarshal([]byte(content), &result) != nil {
		return nil
	}
	if name == "wait" {
		var items []struct {
			Ref         string `json:"ref"`
			State       string `json:"state"`
			ExecutionID string `json:"execution_id"`
		}
		if json.Unmarshal(result["items"], &items) != nil {
			return nil
		}
		materials, _, err := e.Replay.ReplayChildren(ctx, lookup, "", false)
		if err != nil {
			return err
		}
		for _, item := range items {
			if item.State != "ended" {
				continue
			}
			for childID, childName := range materials {
				if childName == item.Ref {
					if _, err := e.projectReplayChild(ctx, lookup, sourceWorkspace, childID, item.ExecutionID); err != nil {
						return err
					}
				}
			}
		}
		return nil
	}
	var sourceID string
	if json.Unmarshal(result["session_id"], &sourceID) != nil || sourceID == "" {
		return nil
	}
	_, id, err := e.Replay.ReplayChildren(ctx, lookup, sourceID, name == "spawn_agent")
	if err != nil || id == "" {
		return err
	}
	result["session_id"], _ = json.Marshal(id)
	if _, ok := result["workspace_path"]; ok {
		result["workspace_path"], _ = json.Marshal(path.Join("/root/智能助手工作空间", id))
	}
	for _, field := range []string{"execution_id", "execution_request_id", "branch"} {
		delete(result, field)
	}
	converted, err := json.Marshal(result)
	if err != nil {
		return err
	}
	message["content"], err = json.Marshal(string(converted))
	return err
}

func (e *Engine) projectReplayChild(ctx context.Context, lookup serverapi.Lookup, sourceWorkspace, sourceID, runID string) (string, error) {
	if sourceID == "" || runID == "" {
		return "", nil
	}
	_, id, err := e.Replay.ReplayChildren(ctx, lookup, sourceID, false)
	if err != nil || id == "" {
		return "", err
	}
	history, err := sessions.ReadRootHistoryAt(sourceWorkspace, sourceID)
	if err != nil {
		return "", err
	}
	end := slices.IndexFunc(history.Entries, func(entry sessions.Entry) bool {
		var execution string
		_ = json.Unmarshal(entry.Extra["run_id"], &execution)
		return entry.Kind == "run_end" && execution == runID
	})
	if end < 0 {
		return "", nil
	}
	writer, err := sessions.OpenWriter(e.Workspace, id, e.Redis.Publisher(id))
	if err != nil {
		return "", err
	}
	defer writer.Close()
	target, err := writer.History()
	if err != nil {
		return "", err
	}
	written := make(map[string]bool, len(target.Entries))
	for _, entry := range target.Entries {
		written[entry.ID] = true
	}
	tip := target.ActiveBranch
	var batch []sessions.Entry
	for _, source := range sessions.HistoryFromEntries(history.Entries[:end]).ActiveBranchEntries() {
		if source.ID == "" || written[source.ID] || (source.LoopName != "" && source.LoopName != "root") {
			continue
		}
		entry := sessions.Entry{ID: source.ID, ParentID: tip, LoopName: "root", Kind: source.Kind}
		switch source.Kind {
		case "", "message":
			entry.Kind, entry.Message = "message", source.Message
			if err := sessions.CopyReplayMessageImages(sourceWorkspace, sourceID, e.Workspace, id, entry.Message); err != nil {
				return "", err
			}
		case "plan_update", "ask_user_answer", "tool_ui":
			entry.Extra = map[string]json.RawMessage{"data": source.Extra["data"]}
		default:
			continue
		}
		batch = append(batch, entry)
		tip = entry.ID
	}
	_, err = writer.AppendImagesBatch(ctx, batch)
	return id, err
}

func (e *Engine) playReplayText(ctx context.Context, lookup serverapi.Lookup, runID, turnID string, boundary uint64, content json.RawMessage) error {
	runes := []rune(sessions.ExchangeInputText(content))
	if len(runes) == 0 {
		return nil
	}
	emit := func(kind, text string) {
		payload, _ := json.Marshal(map[string]any{"type": kind, "after_run_log_seq": boundary,
			"payload": map[string]any{"playback_id": runID, "replayed": true, "loop_name": "root", "turn_id": turnID, "content": text}})
		_ = e.Redis.Publish(ctx, runner.Event{SessionID: lookup.SessionID, Kind: "replay:playback", Payload: payload})
	}
	emit("loop:turn", "")
	size := max(20, (len(runes)+39)/40)
	var checked time.Time
	speed := 5
	for len(runes) > 0 {
		count := min(size, len(runes))
		emit("llm:content:delta", string(runes[:count]))
		runes = runes[count:]
		if time.Since(checked) >= 250*time.Millisecond {
			raw, err := e.Replay.ReplayState(ctx, lookup, nil)
			if err != nil {
				return err
			}
			var current sessions.ReplayState
			if err := json.Unmarshal(raw, &current); err != nil {
				return err
			}
			if current.Speed != 0 {
				speed = current.Speed
			}
			checked = time.Now()
		}
		timer := time.NewTimer(350 * time.Millisecond / time.Duration(max(1, min(5, speed))))
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
	return nil
}

func (r *runState) captureReplayFiles(after bool, previousTip string) {
	if r.claim.Request.Input == nil || !r.claim.Request.Input.RecordWorkspaceSnapshots || r.handle == nil || r.recovering || r.resuming || len(r.activeTools) != 0 {
		return
	}
	ctx, cancel := context.WithTimeout(r.workCtx, 45*time.Second)
	defer cancel()
	if err := r.recordReplayFiles(ctx, after, previousTip); err != nil && r.e.Logger != nil {
		r.e.Logger.Warn("replay file recording unavailable", "session_id", r.lookup.SessionID, "error_type", fmt.Sprintf("%T", err))
	}
}

func (r *runState) recordReplayFiles(ctx context.Context, after bool, previousTip string) error {
	history, err := r.handle.History()
	if err != nil {
		return err
	}
	latest := history.LatestReplayInputID()
	if latest == "" {
		return nil
	}
	beforeID, afterID := latest, ""
	if after {
		beforeID, afterID = "", latest
	} else if previousTip != "" {
		history.ActiveBranch = previousTip
		afterID = history.LatestReplayInputID()
		if beforeID == afterID {
			return nil
		}
	}
	base, err := sessions.OpenReplayFiles(r.e.Workspace, r.lookup.SessionID)
	if err != nil {
		return err
	}
	defer base.Close()
	if afterID != "" {
		if _, err := sessions.LoadReplaySnapshot(base, afterID, false); err != nil {
			if beforeID == "" || !errors.Is(err, fs.ErrNotExist) {
				return err
			}
			afterID = ""
		}
	}
	tasks, err := runner.BackgroundTasksForSession(r.e.Workspace, r.lookup.SessionID)
	if err != nil {
		return err
	}
	for _, task := range tasks {
		completion, notified, err := runner.ObserveBackgroundTask(ctx, task, nil, false)
		if err != nil || (!notified && completion.Status != "succeeded" && completion.Status != "failed") {
			return errors.New("workspace recording skipped while a background task may be writing")
		}
	}
	api, ok := r.e.Server.(*serverapi.Client)
	if !ok {
		return errors.New("sandbox replay files are unavailable")
	}
	env, err := execution.Open(r.spec, api)
	if err != nil {
		return err
	}
	defer env.Close()
	root := r.spec.WorkspaceRoot
	if !strings.HasPrefix(root, "/root/智能助手工作空间/") || root != path.Clean(root) {
		return errors.New("invalid workspace for file recording")
	}
	snapshot := make(map[string]string)
	var total int
	directories := 0
	var scan func(string) error
	scan = func(directory string) error {
		directories++
		if directories > 10000 || strings.Count(directory, "/") > 32 {
			return errors.New("workspace recording exceeds the directory limit")
		}
		items, err := execution.ListWorkspaceFiles(ctx, env, path.Join(root, directory), root)
		if err != nil {
			return err
		}
		for _, item := range items {
			if strings.Contains(item.Name, "/") || item.Name == "." || item.Name == ".." {
				continue
			}
			name := path.Join(directory, item.Name)
			if !sessions.ValidReplayFilePath(name) {
				continue
			}
			if item.IsDir {
				if err := scan(name); err != nil {
					return err
				}
				continue
			}
			data, err := env.ReadWorkspaceFile(ctx, path.Join(root, name), root, sessions.ReplayFileMaxBytes)
			if err != nil {
				return err
			}
			total += len(data)
			if total > 128<<20 || len(snapshot) >= 10000 {
				return errors.New("workspace recording exceeds the size limit")
			}
			digest, err := sessions.StoreReplayFile(base, data)
			if err != nil {
				return err
			}
			snapshot[name] = digest
		}
		return nil
	}
	if err := scan(""); err != nil {
		return err
	}
	if afterID != "" {
		if err := sessions.StoreReplaySnapshot(base, afterID, true, snapshot); err != nil {
			return err
		}
	}
	if beforeID != "" {
		return sessions.StoreReplaySnapshot(base, beforeID, false, snapshot)
	}
	return nil
}

func recordedReplayCWD(entry sessions.Entry, cwd string) string {
	var change struct {
		To string `json:"to"`
	}
	switch entry.Kind {
	case "workspace_change":
		if string(entry.Extra["requires_confirmation"]) == "true" {
			return cwd
		}
		_ = json.Unmarshal(entry.Extra["data"], &change)
	case "", "message":
		var message struct {
			Role    string          `json:"role"`
			Error   bool            `json:"_error"`
			Changed json.RawMessage `json:"_workspace_change"`
		}
		if json.Unmarshal(entry.Message, &message) == nil && message.Role == "tool" && !message.Error {
			_ = json.Unmarshal(message.Changed, &change)
		}
	}
	if path.IsAbs(change.To) {
		return path.Clean(change.To)
	}
	return cwd
}

func recordedReplayWrite(sourceSessionID, sourceCWD string, call llm.ToolCall) (string, []byte, bool) {
	switch call.Function.Name {
	case "Write", "builtin:Write", "builtin_Write":
	default:
		return "", nil, false
	}
	var args struct {
		FilePath string  `json:"file_path"`
		Content  *string `json:"content"`
	}
	if json.Unmarshal([]byte(call.Function.Arguments), &args) != nil || args.Content == nil {
		return "", nil, false
	}
	if args.FilePath == "" || strings.ContainsAny(args.FilePath, "\\$\x00") || strings.HasPrefix(args.FilePath, "~") {
		return "", nil, false
	}
	destination := path.Clean(args.FilePath)
	if !path.IsAbs(destination) {
		destination = path.Join(sourceCWD, destination)
	}
	name, inside := strings.CutPrefix(destination, path.Join("/root/智能助手工作空间", sourceSessionID)+"/")
	if !inside {
		return "", nil, false
	}
	if !fs.ValidPath(name) || name == "." || strings.ContainsAny(name, "\\$\x00") {
		return "", nil, false
	}
	for _, segment := range strings.Split(name, "/") {
		if segment == ".blade" {
			return "", nil, false
		}
	}
	return name, []byte(*args.Content), true
}

func (e *Engine) updateReplayState(ctx context.Context, lookup serverapi.Lookup, fields map[string]any) error {
	_, err := e.Replay.ReplayState(ctx, lookup, fields)
	return err
}
