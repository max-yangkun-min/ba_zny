package projections

import (
	"math"
	"sort"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/pycompat"
)

type historyChildPause struct {
	parentLoop, parentTool string
	payload                map[string]any
}

// HistoryReducer owns one visible history. REST rebuilds and live appends use
// the same rules; callers rebuild it when branch selection or files change.
// Turns returned to consumers are cloned so later appends cannot mutate them.
type HistoryReducer struct {
	chatRuns              map[string]*RunTiming
	activeChatTurns       map[string][]int
	builder               *ProjectionBuilder
	projections           []TurnProjection
	lastAssistant         map[string]int
	pendingMemory         map[string]MemoryInjectPending
	pendingChild          PendingChildPauseMap
	interruptedQuestions  map[string]bool
	deferredChildPauses   []historyChildPause
	answeredChild         map[string]bool
	childPauseSourceLoops map[string]map[string]string
	aliases               map[string]int
	latestRootMessage     int
	dirty                 map[int]bool
	toolTurns             map[string]int
	workflowCalls         map[string]string
	compactionTurns       map[string]int
	savedAnnotations      map[int][]map[string]any
	RecordsProcessed      uint64
}

func NewHistoryReducer(b *ProjectionBuilder) *HistoryReducer {
	return &HistoryReducer{builder: b, chatRuns: map[string]*RunTiming{}, activeChatTurns: map[string][]int{}, projections: []TurnProjection{}, lastAssistant: map[string]int{}, pendingMemory: map[string]MemoryInjectPending{},
		pendingChild: make(PendingChildPauseMap), interruptedQuestions: map[string]bool{}, answeredChild: map[string]bool{}, childPauseSourceLoops: map[string]map[string]string{},
		aliases: map[string]int{}, latestRootMessage: -1,
		toolTurns: map[string]int{}, workflowCalls: map[string]string{}, compactionTurns: map[string]int{}, savedAnnotations: map[int][]map[string]any{}}
}
func (r *HistoryReducer) touch(i int) *TurnProjection { r.dirty[i] = true; return &r.projections[i] }
func (r *HistoryReducer) Turns() []TurnProjection     { return r.projections }

// Changed returns detached snapshots of only turns touched by the last append.
func (r *HistoryReducer) Changed() []TurnProjection {
	indices := make([]int, 0, len(r.dirty))
	for i := range r.dirty {
		indices = append(indices, i)
	}
	sort.Ints(indices)
	turns := make([]TurnProjection, 0, len(indices))
	for _, i := range indices {
		turns = append(turns, cloneHistoryTurn(r.projections[i]))
	}
	return turns
}
func (r *HistoryReducer) Append(entries, annotations []map[string]any) error {
	return r.appendEntries(entries, annotations, true)
}

func (r *HistoryReducer) appendEntries(entries, annotations []map[string]any, readClocks bool) error {
	b := r.builder
	r.dirty = map[int]bool{}
	firstNew := len(r.projections)
	r.RecordsProcessed += uint64(len(entries) + len(annotations))
	reconcileChildren := firstNew == 0
	for _, entry := range entries {
		if asString(entry["kind"]) == "child_pause" || asString(entry["kind"]) == "ask_user_answer" || stringOrDefault(entry["loop_name"], "root") != "root" {
			reconcileChildren = true
		}
	}
	for _, entry := range entries {
		if stringOrDefault(entry["kind"], "") != "child_pause" {
			continue
		}
		_, _, payload, ok := ParseChildPauseEntry(entry)
		if !ok {
			continue
		}
		_, childLoop, childTool, description := NormalizeChildPause(payload, "")
		if childTool != "" && childLoop != "" && description != "" {
			r.childPauseSourceLoops[childTool] = map[string]string{
				"loop_name":   childLoop,
				"description": description,
			}
		}
	}
	for _, entry := range entries {
		kind := stringOrDefault(entry["kind"], "message")
		if readClocks && (kind == "run_start" || kind == "run_end") {
			r.readChatRun(entry)
		}
		if kind == "loop_started" || kind == "loop_ended" {
			for _, event := range EventsFromRecord(entry) {
				loop := stringOrDefault(event.Payload["loop_name"], "root")
				if turn := b.specialNotification(event.Type, loop, event.Payload); turn != nil {
					r.projections = append(r.projections, *turn)
				}
			}
			continue
		}
		if kind == "compaction" || kind == "tool_result_archive" || IsCompactionRunControl(entry) {
			for _, event := range EventsFromRecord(entry) {
				turn, err := b.projectCompaction(event)
				if err != nil {
					return err
				}
				if turn == nil {
					continue
				}
				if index, exists := r.compactionTurns[turn.TurnID]; exists {
					turn.Sequence = r.projections[index].Sequence
					*r.touch(index) = *turn
				} else {
					r.compactionTurns[turn.TurnID] = len(r.projections)
					r.projections = append(r.projections, *turn)
				}
			}
			continue
		}
		if kind == "run_end" && asString(entry["status"]) == "interrupted" {
			loop := stringOrDefault(entry["loop_name"], "root")
			loops := map[string]bool{loop: true}
			if loop == "root" {
				for id, pause := range r.pendingChild {
					loops[pause["child_loop_name"]], loops[pause["parent_loop_name"]] = true, true
					r.interruptedQuestions[id], r.interruptedQuestions[pause["parent_tool_call_id"]] = true, true
				}
				clear(r.pendingChild)
				r.deferredChildPauses = nil
			}
			for loop := range loops {
				if index, ok := r.lastAssistant[loop]; ok && interruptQuestionWait(&r.projections[index]) {
					r.dirty[index] = true
				}
			}
			continue
		}
		if kind == "run_end" && asString(entry["status"]) == "waiting_for_input" {
			pause := mapValue(EventsFromRecord(entry)[0].Payload["pause_tool_data"])
			if pause != nil && mapValue(pause["source_loop"]) == nil && lastComponent(asString(pause["name"]), ":") == "AskUserQuestion" {
				if index, ok := r.lastAssistant["root"]; ok && index >= 0 && index < len(r.projections) {
					ApplyAskUserPauseToTurn(r.touch(index), pause, asString(pause["tool_call_id"]), "", "", b.displayNameResolver)
				}
			}
			continue
		}
		if kind == "planning_enter" {
			mode := EventsFromRecord(entry)[0].Payload
			r.projections = append(r.projections, HistoryMarker(
				firstNonEmpty(asString(mode["entry_id"]), b.nextTurnID("planning_enter")),
				b.nextSequence(), stringOrDefault(entry["loop_name"], "root"),
				ContentModeChange, map[string]string{"from": asString(mode["from"]), "to": asString(mode["to"])}, nil,
			))
			continue
		}
		if kind == "planning_exit" {
			mode := EventsFromRecord(entry)[0].Payload
			r.projections = append(r.projections, HistoryMarker(
				firstNonEmpty(asString(mode["entry_id"]), b.nextTurnID("planning_exit")),
				b.nextSequence(), stringOrDefault(entry["loop_name"], "root"),
				ContentModeChange, map[string]string{"from": asString(mode["from"]), "to": asString(mode["to"])}, nil,
			))
			continue
		}
		if kind == "mode_change" {
			data := EventsFromRecord(entry)[0].Payload
			var content map[string]string
			if mapValue(entry["data"]) != nil {
				content = b.modeChangeContent(data["from"], data["to"])
			} else {
				content = map[string]string{}
			}
			r.projections = append(r.projections, HistoryMarker(
				firstNonEmpty(asString(data["entry_id"]), b.nextTurnID("mode_change")),
				b.nextSequence(), stringOrDefault(entry["loop_name"], "root"),
				ContentModeChange, content, nil,
			))
			continue
		}
		if kind == "workspace_change" {
			events := EventsFromRecord(entry)
			if len(events) == 0 {
				continue
			}
			change := mapValue(events[0].Payload["workspace_change"])
			if change == nil {
				change = map[string]any{}
			}
			r.projections = append(r.projections, b.workspaceChangeNotification(
				stringOrDefault(entry["loop_name"], "root"), change,
				firstNonEmpty(asString(entry["id"]), b.nextTurnID("workspace_change")),
			))
			continue
		}
		if kind == "plan_update" {
			if loop := stringOrDefault(entry["loop_name"], "root"); loop == "root" {
				r.projections = append(r.projections, HistoryMarker(
					firstNonEmpty(asString(entry["id"]), b.nextTurnID("plan_update")),
					b.nextSequence(), loop, ContentPlanUpdate, mapValue(entry["data"]), nil,
				))
			}
			continue
		}
		if kind == "plan_status" {
			events := EventsFromRecord(entry)
			data := mapValue(events[0].Payload["data"])
			r.projections = append(r.projections, HistoryMarker(
				firstNonEmpty(asString(events[0].Payload["id"]), b.nextTurnID("plan_status")),
				b.nextSequence(), stringOrDefault(entry["loop_name"], "root"),
				ContentPlanStatus, planStatusContent(data), nil,
			))
			continue
		}
		if kind == "memory_inject" {
			loopID := stringOrDefault(entry["loop_name"], "root")
			if data := mapValue(entry["data"]); data != nil {
				refs := memoryRefsFromAny(data["memory_refs"])
				if len(refs) > 0 {
					r.pendingMemory[loopID] = MemoryInjectPending{TurnID: asString(data["turn_id"]), Refs: refs}
				}
			}
			continue
		}
		if kind == "context" {
			if mapValue(entry["data"])["contribution_name"] == "session:plan" {
				continue
			}
			contextTurn := BuildContextTurn(entry, b.nextSequence(), func() string {
				return b.nextTurnID("context")
			})
			if contextTurn != nil {
				r.projections = append(r.projections, *contextTurn)
			}
			continue
		}
		if kind == "child_pause" {
			parentLoop, parentTool, pausePayload, ok := ParseChildPauseEntry(entry)
			if !ok {
				continue
			}
			r.deferredChildPauses = append(r.deferredChildPauses, historyChildPause{parentLoop: parentLoop, parentTool: parentTool, payload: pausePayload})
			_, childLoop, childTool, description := NormalizeChildPause(pausePayload, "")
			if childTool != "" && childLoop != "" && description != "" {
				r.childPauseSourceLoops[childTool] = map[string]string{
					"loop_name":   childLoop,
					"description": description,
				}
			}
			if childLoop != "" && description != "" {
				b.LoopDescriptions[childLoop] = description
			}
			var parentTurn, childTurn *TurnProjection
			if index, exists := r.lastAssistant[parentLoop]; exists && index >= 0 && index < len(r.projections) {
				parentTurn = r.touch(index)
			}
			if index, exists := r.lastAssistant[childLoop]; exists && index >= 0 && index < len(r.projections) {
				childTurn = r.touch(index)
			}
			ApplyChildPause(parentTurn, childTurn, parentLoop, parentTool, pausePayload, b.displayNameResolver, r.pendingChild)
			continue
		}
		if kind == "ask_user_answer" {
			events := EventsFromRecord(entry)
			answerEvent := events[0]
			data := mapValue(answerEvent.Payload["answer_data"])
			toolID := asString(answerEvent.Payload["tool_call_id"])
			if toolID != "" {
				r.answeredChild[toolID] = true
			}
			ClearChildPause(toolID, r.pendingChild,
				func(loop string) *TurnProjection {
					if index, ok := r.lastAssistant[loop]; ok && index >= 0 && index < len(r.projections) {
						return r.touch(index)
					}
					return nil
				},
				func(loop string) *TurnProjection {
					if index, ok := r.lastAssistant[loop]; ok && index >= 0 && index < len(r.projections) {
						return r.touch(index)
					}
					return nil
				},
			)
			loopID := stringOrDefault(entry["loop_name"], "root")
			if index, ok := r.lastAssistant[loopID]; ok && index >= 0 && index < len(r.projections) {
				ClearAskUserPause(r.touch(index), toolID)
			}
			markerID := asString(answerEvent.Payload["entry_id"])
			if markerID == "" {
				markerID = b.nextTurnID("ask_user_answer")
			}
			marker := b.answerMarker(markerID, loopID, toolID, data, optionalStringValue(entry["client_request_id"]), answerEvent)
			r.projections = append(r.projections, marker)
			continue
		}
		if kind == "tool_ui" {
			toolID, ui, object := extractUIEntry(entry)
			loop := stringOrDefault(entry["loop_name"], "root")
			if i, ok := r.toolTurns[toolID]; object && ok && r.projections[i].LoopID == loop {
				AttachToolUIToProjection(r.touch(i), toolID, ui)
			} else {
				standalone := []TurnProjection{}
				ApplyHistoryToolUIEntry(&standalone, entry, b.nextSequence)
				r.projections = append(r.projections, standalone...)
			}
			continue
		}
		if kind == "workflow_run_started" || kind == "workflow_run_ended" {
			data := mapValue(entry["data"])
			runID := asString(data["workflow_run_id"])
			if kind == "workflow_run_started" {
				if runID != "" {
					r.workflowCalls[runID] = asString(data["tool_call_id"])
				}
			} else if asString(data["status"]) == "cancelled" {
				callID := r.workflowCalls[runID]
				if i, ok := r.toolTurns[callID]; ok && callID != "" {
					turn := r.touch(i)
					for j := range turn.ToolCalls {
						if turn.ToolCalls[j].ID == callID && turn.ToolCalls[j].Status == ToolPending {
							turn.ToolCalls[j].Status = ToolCancelled
						}
					}
				}
			}
			continue
		}
		if kind == "workflow_step" {
			if data := mapValue(entry["data"]); data != nil {
				toolID := asString(data["tool_call_id"])
				if i, ok := r.toolTurns[toolID]; ok && r.projections[i].LoopID == stringOrDefault(entry["loop_name"], "root") {
					attachWorkflowStep(r.touch(i), data)
				}
			}
			continue
		}
		if kind != "" && kind != "message" && kind != "planning_summary" && kind != "tool_result" {
			continue
		}
		loopID := stringOrDefault(entry["loop_name"], "root")
		if kind == "tool_result" {
			data := mapValue(entry["data"])
			if data == nil {
				continue
			}
			if index, ok := r.lastAssistant[loopID]; ok && index < len(r.projections) {
				result := valueOr(data["content"], "")
				duration := roundedNonNegativeIntPtr(data["duration_ms"])
				var parallel *bool
				if value, ok := data["ran_in_parallel"].(bool); ok {
					parallel = &value
				}
				toolID := asString(data["tool_call_id"])
				sourceLoop := r.childPauseSourceLoops[toolID]
				if sourceLoop == nil {
					sourceLoop = SourceLoopFor(loopID, b.LoopDescriptions)
				}
				AttachToolResultToProjectionWithSource(r.touch(index), toolID, result, duration, parallel, pycompat.Truthy(data["is_error"]), sourceLoop, nil)
			}
			continue
		}
		message := mapValue(entry["message"])
		if message == nil {
			continue
		}
		role := stringOrDefault(message["role"], "assistant")
		entryID := asString(entry["id"])
		if entryID == "" {
			entryID = b.nextTurnID(role)
		}
		if role == "tool" {
			toolID := asString(message["tool_call_id"])
			if index, ok := r.toolTurns[toolID]; ok && index < len(r.projections) && r.projections[index].LoopID == loopID {
				result := valueOr(message["content"], "")
				duration := truncatedNonNegativeIntPtr(message["_duration_ms"])
				var parallel *bool
				if value, ok := message["_ran_in_parallel"].(bool); ok {
					parallel = &value
				}
				var startedAt *string
				if value, ok := message["_started_at"].(string); ok {
					startedAt = &value
				}
				toolID := asString(message["tool_call_id"])
				sourceLoop := r.childPauseSourceLoops[toolID]
				if sourceLoop == nil {
					sourceLoop = SourceLoopFor(loopID, b.LoopDescriptions)
				}
				AttachToolResultToProjectionWithSource(r.touch(index), toolID, result, duration, parallel, pycompat.Truthy(message["_error"]), sourceLoop, startedAt, message["_tool_pending"] == true)
				applyToolEvidence(r.touch(index).ToolCalls, toolID, message["_evidence"], ToolDone)
				if recorded := asString(message["replay_recorded_result"]); recorded != "" {
					for call := range r.projections[index].ToolCalls {
						if r.projections[index].ToolCalls[call].ID == toolID {
							r.projections[index].ToolCalls[call].RecordedResult = recorded
							break
						}
					}
				}
			}
			for _, event := range EventsFromRecord(entry) {
				if event.Type == "workspace:changed" {
					if change := mapValue(event.Payload["workspace_change"]); change != nil {
						r.projections = append(r.projections, b.workspaceChangeNotification(loopID, change, asString(event.Payload["entry_id"])))
					}
				}
			}
			continue
		}
		if role == "user" {
			delete(r.lastAssistant, loopID)
			delete(r.pendingMemory, loopID)
			display := valueOr(message["_display_content"], valueOr(message["content"], ""))
			turn := TurnProjection{ID: entryID, Sequence: b.nextSequence(), TurnID: entryID, LoopID: loopID, Kind: KindMessage, Role: RoleUser, Status: StatusCompleted, Blocks: []ContentBlock{{Type: ContentText, Content: display}}, ToolCalls: []ToolCallProjection{}, DurationMS: nil, StartedAt: optionalStringValue(entry["timestamp"]), ClientRequestID: optionalStringValue(entry["client_request_id"])}
			if source := mapValue(entry["input_source"]); completionNotification(source) != "" {
				turn.Role = RoleSystem
				turn.Blocks = []ContentBlock{BuildSystemNotificationBlock(completionNotification(source), "done", asString(display), nil, source)}
			}
			if refs, ok := message["refs"].([]any); ok {
				for _, item := range refs {
					if ref, ok := item.(map[string]any); ok && (ref["provider"] == "plugin" || ref["provider"] == "skill") {
						turn.Refs = append(turn.Refs, ref)
					}
				}
			}
			if attachments, ok := message["context_attachments"].([]any); ok {
				for _, item := range attachments {
					if attachment, ok := item.(map[string]any); ok {
						turn.ContextAttachments = append(turn.ContextAttachments, attachment)
					}
				}
			}
			turn.TopicAssetRefs = topicAssetRefs(message["topic_asset_refs"])
			source := mapValue(entry["input_source"])
			if asString(source["source_kind"]) == "bg_bash" {
				turn.Role = RoleSystem
				var title string
				if tasks, ok := entry["background_tasks"].([]any); ok && len(tasks) > 0 {
					task := mapValue(tasks[0])
					title = asString(task["description"])
				}
				turn.Blocks = append(turn.Blocks, BuildSystemNotificationBlock("bg:wakeup", "done", title, nil, source))
			} else if message["_start_reason"] == "background-completion" {
				turn.Blocks = append(turn.Blocks, ContentBlock{Type: ContentSystemNotification, Content: map[string]any{"notification_type": "bg:wakeup"}})
			}
			if source := mapValue(message["_pack_event"]); source != nil && asString(source["pack"]) != "" && asString(source["event_id"]) != "" {
				turn.Blocks = append(turn.Blocks, BuildSystemNotificationBlock("pack:event", "received", "来自『"+asString(source["title"])+"』的事件", nil, source))
			}
			r.attachChatRun(&turn, entry)
			r.projections = append(r.projections, turn)
			r.aliases[entryID] = len(r.projections) - 1
			if loopID == "root" {
				r.latestRootMessage = len(r.projections) - 1
			}
			continue
		}
		if role == "system" {
			content := valueOr(message["content"], "")
			turn := TurnProjection{ID: entryID, Sequence: b.nextSequence(), TurnID: entryID, LoopID: loopID, Kind: KindMessage, Role: RoleSystem, Status: StatusCompleted, Blocks: []ContentBlock{{Type: ContentText, Content: content}}, ToolCalls: []ToolCallProjection{}, DurationMS: nil, StartedAt: optionalStringValue(entry["timestamp"])}
			r.projections = append(r.projections, turn)
			r.aliases[entryID] = len(r.projections) - 1
			continue
		}
		if role != "assistant" {
			continue
		}
		refs := []MemoryRef(nil)
		if pending, ok := r.pendingMemory[loopID]; ok && (pending.TurnID == "" || pending.TurnID == entryID) {
			delete(r.pendingMemory, loopID)
			refs = cloneMemoryRefs(pending.Refs)
			if pending.TurnID != "" {
				entryID = pending.TurnID
			}
		}
		started := optionalStringValue(entry["started_at"])
		if started == nil {
			started = optionalStringValue(entry["timestamp"])
		}
		turn := ProjectionFromAssistantMessage(ProjectionFromAssistantMessageOptions{EntryID: entryID, LoopID: loopID, Message: message, Sequence: b.nextSequence(), StartedAt: started, DisplayName: b.displayNameResolver})
		turn.MemoryRefs = refs
		r.attachChatRun(&turn, entry)
		r.projections = append(r.projections, turn)
		r.lastAssistant[loopID] = len(r.projections) - 1
		for _, call := range turn.ToolCalls {
			r.toolTurns[call.ID] = len(r.projections) - 1
		}
		r.aliases[entryID] = len(r.projections) - 1
		if loopID == "root" {
			r.latestRootMessage = len(r.projections) - 1
		}
	}
	if reconcileChildren {
		for _, deferred := range r.deferredChildPauses {
			_, _, childTool, _ := NormalizeChildPause(deferred.payload, "")
			if childTool == "" {
				continue
			}
			_, childLoop, _, _ := NormalizeChildPause(deferred.payload, "")
			if r.answeredChild[childTool] {
				delete(r.pendingChild, childTool)
				if i, ok := r.toolTurns[childTool]; ok {
					r.touch(i)
					clearAnsweredChildPause(r.projections[i:i+1], childLoop, childTool, deferred.payload, b.displayNameResolver)
				}
				if i, ok := r.toolTurns[deferred.parentTool]; ok {
					r.touch(i)
					clearPendingAskUserPause(r.projections[i:i+1], deferred.parentLoop, deferred.parentTool)
				}
				continue
			}
			if _, stillPending := r.pendingChild[childTool]; !stillPending {
				continue
			}
			var parentTurn, childTurn *TurnProjection
			if index, exists := r.lastAssistant[deferred.parentLoop]; exists && index >= 0 && index < len(r.projections) {
				parentTurn = r.touch(index)
			}
			if index, exists := r.lastAssistant[childLoop]; exists && index >= 0 && index < len(r.projections) {
				childTurn = r.touch(index)
			}
			ApplyChildPause(parentTurn, childTurn, deferred.parentLoop, deferred.parentTool, deferred.payload, b.displayNameResolver, r.pendingChild)
		}
	}
	// Separate child logs can be merged after their parent's terminal record.
	for id := range r.interruptedQuestions {
		if index, ok := r.toolTurns[id]; ok {
			turn := r.touch(index)
			for i := range turn.ToolCalls {
				if turn.ToolCalls[i].ID == id {
					turn.ToolCalls[i].Status = ToolCancelled
					turn.ToolCalls[i].PendingQuestionRef = nil
					turn.Status = StatusInterrupted
				}
			}
		}
	}
	for i := firstNew; i < len(r.projections); i++ {
		r.dirty[i] = true
	}
	for i := range r.dirty {
		for _, call := range r.projections[i].ToolCalls {
			r.toolTurns[call.ID] = i
		}
	}
	incoming := annotations
	annotations = nil
	for i := range r.dirty {
		annotations = append(annotations, r.savedAnnotations[i]...)
	}
	annotations = append(annotations, incoming...)
	for _, annotation := range incoming {
		data := mapValue(annotation["data"])
		id := firstNonEmpty(asString(data["turn_id"]), asString(data["assistant_entry_id"]))
		i, ok := r.aliases[id]
		if asString(annotation["kind"]) == "run_timing" {
			events := EventsFromRecord(annotation)
			if len(events) > 0 {
				i, ok = r.toolTurns[asString(events[0].Payload["parent_fork_tool_call_id"])]
			}
		}
		if ok {
			r.savedAnnotations[i] = append(r.savedAnnotations[i], annotation)
		}
	}
	for _, annotation := range annotations {
		kind := stringOrDefault(annotation["kind"], "")
		data := mapValue(annotation["data"])
		if data == nil {
			continue
		}
		switch kind {
		case "turn_error":
			index, ok := r.aliases[asString(data["turn_id"])]
			if ok && index >= 0 && index < len(r.projections) && r.touch(index).Status == StatusFailed {
				r.touch(index).ErrorMessage = optionalStringValue(data["error_message"])
			}
		case "run_timing":
			events := EventsFromRecord(annotation)
			if len(events) == 0 || events[0].Type != "subagent:timing" {
				continue
			}
			run, ok := events[0].Payload["run"].(RunTiming)
			if !ok {
				continue
			}
			parentToolCallID := asString(events[0].Payload["parent_fork_tool_call_id"])
			if i, ok := r.toolTurns[parentToolCallID]; ok {
				for j := range r.projections[i].ToolCalls {
					if r.projections[i].ToolCalls[j].ID == parentToolCallID {
						r.touch(i).ToolCalls[j].SubagentRuns = upsertSubagentRun(r.projections[i].ToolCalls[j].SubagentRuns, run)
						break
					}
				}
			}
		case "turn_timing":
			turnID := asString(data["turn_id"])
			index, ok := r.aliases[turnID]
			if !ok || index < 0 || index >= len(r.projections) {
				continue
			}
			duration, ok := numberFloat(data["first_token_delivery_ms"])
			if !ok || duration < 0 || math.IsNaN(duration) || math.IsInf(duration, 0) {
				continue
			}
			r.touch(index).FirstTokenDeliveryMS = &duration
		case "post_chat_followup":
			// 按 assistant_entry_id 精确定位到它所属的那条 assistant 轮，不能只看
			// latestRootMessage：批量重建时所有 entries 先处理完，latestRootMessage 已经
			// 指向会话最后一条 assistant，前面各轮的小结会被整批丢掉。
			index, ok := r.aliases[asString(data["assistant_entry_id"])]
			if !ok || index < 0 || index >= len(r.projections) {
				continue
			}
			latest := r.touch(index)
			if latest.Role != RoleAssistant {
				continue
			}
			latest.PostChatFollowup = NormalizePostChatFollowup(data, latest.TurnID)
		}
	}
	if index, ok := r.lastAssistant["root"]; ok && r.dirty[index] && index >= 0 && index < len(r.projections) {
		root := r.touch(index)
		for _, call := range append([]ToolCallProjection(nil), root.ToolCalls...) {
			if r.answeredChild[call.ID] || call.Status == ToolError || call.Status == ToolCancelled || call.ToolName == "" {
				continue
			}
			name := call.ToolName
			if strings.LastIndex(name, ":") >= 0 {
				name = name[strings.LastIndex(name, ":")+1:]
			}
			if name != "AskUserQuestion" {
				continue
			}
			arguments := map[string]any{}
			if call.Arguments != "" {
				_ = decodeUseNumber([]byte(call.Arguments), &arguments)
			}
			if resultText, ok := call.Result.(string); ok && resultText != "" {
				var resultArguments map[string]any
				if decodeUseNumber([]byte(resultText), &resultArguments) == nil {
					if questions, exists := resultArguments["questions"]; exists && anySlice(questions) != nil {
						arguments["questions"] = questions
					}
				}
			}
			ApplyAskUserPauseToTurn(root, map[string]any{"name": call.ToolName, "tool_call_id": call.ID, "arguments": arguments}, call.ID, "", "", b.displayNameResolver)
		}
	}
	return nil
}

func cloneHistoryTurn(turn TurnProjection) TurnProjection {
	copy := turn
	copy.ChatRun = cloneChatRun(turn.ChatRun)
	copy.Blocks = append([]ContentBlock{}, turn.Blocks...)
	for i := range copy.Blocks {
		copy.Blocks[i].Content = cloneAny(copy.Blocks[i].Content)
	}
	copy.ToolCalls = append([]ToolCallProjection{}, turn.ToolCalls...)
	for i := range copy.ToolCalls {
		copy.ToolCalls[i].Result = cloneAny(copy.ToolCalls[i].Result)
		if copy.ToolCalls[i].SubagentRuns != nil {
			copy.ToolCalls[i].SubagentRuns = append([]RunTiming{}, copy.ToolCalls[i].SubagentRuns...)
		}
	}
	return copy
}
