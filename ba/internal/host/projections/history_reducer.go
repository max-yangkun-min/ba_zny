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
	builder               *ProjectionBuilder
	projections           []TurnProjection
	lastAssistant         map[string]int
	pendingMemory         map[string]MemoryInjectPending
	pendingChild          PendingChildPauseMap
	deferredChildPauses   []historyChildPause
	answeredChild         map[string]bool
	childPauseSourceLoops map[string]map[string]string
	nativeToolTurns       map[string]struct{}
	aliases               map[string]int
	latestRootMessage     int
	dirty                 map[int]bool
	toolTurns             map[string]int
	workflowCalls         map[string]string // workflow_run_id → its workflow:run tool call
	savedAnnotations      map[int][]map[string]any
	RecordsProcessed      uint64
}

func NewHistoryReducer(b *ProjectionBuilder) *HistoryReducer {
	return &HistoryReducer{builder: b, projections: []TurnProjection{}, lastAssistant: map[string]int{}, pendingMemory: map[string]MemoryInjectPending{},
		pendingChild: make(PendingChildPauseMap), answeredChild: map[string]bool{}, childPauseSourceLoops: map[string]map[string]string{},
		nativeToolTurns: map[string]struct{}{}, aliases: map[string]int{}, latestRootMessage: -1,
		toolTurns: map[string]int{}, workflowCalls: map[string]string{}, savedAnnotations: map[int][]map[string]any{}}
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
		if kind == "loop_started" || kind == "loop_ended" {
			for _, event := range EventsFromRecord(entry) {
				result, err := b.OnEventWithError(event)
				if err != nil {
					return err
				}
				if turn, ok := result.(TurnProjection); ok {
					r.projections = append(r.projections, turn)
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
			contextTurn := BuildContextTurn(entry, b.nextSequence(), func() string {
				return b.nextTurnID("context")
			})
			if contextTurn != nil {
				r.projections = append(r.projections, *contextTurn)
			}
			continue
		}
		if kind == "compaction" || kind == "tool_result_archive" {
			for _, event := range EventsFromRecord(entry) {
				result, err := b.OnEventWithError(event)
				if err != nil {
					return err
				}
				if turn, ok := result.(TurnProjection); ok {
					r.projections = append(r.projections, turn)
				}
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
			var parentTurn, childTurn any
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
				func(loop string) any {
					if index, ok := r.lastAssistant[loop]; ok && index >= 0 && index < len(r.projections) {
						return r.touch(index)
					}
					return nil
				},
				func(loop string) any {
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
			// An interrupted flow writes its end record but no tool result:
			// settle the call from the end record, as the live run:end did.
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
			// A fixed-flow step: attach it to the workflow:run call it belongs to.
			if data := mapValue(entry["data"]); data != nil {
				toolID := asString(data["tool_call_id"])
				if i, ok := r.toolTurns[toolID]; ok && r.projections[i].LoopID == stringOrDefault(entry["loop_name"], "root") {
					attachWorkflowStep(r.touch(i), data)
				}
			}
			continue
		}
		if kind != "" && kind != "message" && kind != "planning_summary" && kind != "tool_result" {
			// Special kinds belong to #2212/#2213.  Leave them visible to a
			// future history adapter rather than guessing their semantics here.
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
			if index, ok := r.lastAssistant[loopID]; ok && index < len(r.projections) {
				result := valueOr(message["content"], "")
				// Persisted tool messages use Python's explicit int() cast,
				// which truncates toward zero; live tool-result events use
				// round() in handleToolResultDone below.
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
				AttachToolResultToProjectionWithSource(r.touch(index), toolID, result, duration, parallel, pycompat.Truthy(message["_error"]), sourceLoop, startedAt)
				applyToolEvidence(r.touch(index).ToolCalls, toolID, message["_evidence"], ToolDone)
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
			if message["_start_reason"] == "background-completion" {
				turn.Blocks = append(turn.Blocks, ContentBlock{Type: ContentSystemNotification, Content: map[string]any{"notification_type": "bg:wakeup"}})
			}
			r.projections = append(r.projections, turn)
			r.aliases[entryID] = len(r.projections) - 1
			if loopID == "root" {
				r.latestRootMessage = len(r.projections) - 1
			}
			continue
		}
		if role == "system" {
			// Persisted system messages (for example the reaper reason for
			// forcibly stopping a runaway session) are user-visible history.
			// Keep them as completed system turns instead of dropping them via
			// the assistant-only branch below.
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
		isNative := false
		for _, call := range mapSlice(message["tool_calls"]) {
			if asString(call["provider"]) != "" {
				isNative = true
				break
			}
		}
		if previous, ok := r.lastAssistant[loopID]; ok && previous == len(r.projections)-1 && r.projections[previous].TurnID != "" {
			if _, native := r.nativeToolTurns[r.projections[previous].TurnID]; native {
				merged := r.touch(previous)
				merged.Blocks = append(merged.Blocks, turn.Blocks...)
				merged.ToolCalls = append(merged.ToolCalls, turn.ToolCalls...)
				merged.Status = turn.Status
				merged.ErrorMessage = turn.ErrorMessage
				// Python folds with `projection.duration_ms or previous`, so a
				// nil (unknown) or zero value never replaces the earlier span.
				if turn.DurationMS != nil && *turn.DurationMS != 0 {
					merged.DurationMS = turn.DurationMS
				}
				if turn.Model != nil {
					merged.Model = turn.Model
				}
				if turn.Usage != nil {
					merged.Usage = turn.Usage
				}
				if turn.FirstTokenMS != nil {
					merged.FirstTokenMS = turn.FirstTokenMS
				}
				if turn.StreamDurationMS != nil {
					merged.StreamDurationMS = turn.StreamDurationMS
				}
				if turn.FirstTokenDeliveryMS != nil {
					merged.FirstTokenDeliveryMS = turn.FirstTokenDeliveryMS
				}
				// Producer-reported timing wins; an earlier entry may only
				// carry the persistence-time fallback, which must not pin the
				// folded turn to a bookkeeping timestamp.
				if turn.HasReportedTiming {
					merged.StartedAt = turn.StartedAt
					merged.HasReportedTiming = true
				} else if !merged.HasReportedTiming {
					if merged.StartedAt == nil || *merged.StartedAt == "" {
						merged.StartedAt = turn.StartedAt
					}
				}
				if len(turn.MemoryRefs) > 0 {
					merged.MemoryRefs = cloneMemoryRefs(turn.MemoryRefs)
				}
				oldID := merged.TurnID
				merged.ID, merged.TurnID = turn.ID, turn.TurnID
				delete(r.nativeToolTurns, oldID)
				r.aliases[entryID] = previous
				for _, call := range merged.ToolCalls {
					r.toolTurns[call.ID] = previous
				}
				if isNative {
					r.nativeToolTurns[merged.TurnID] = struct{}{}
				}
				if loopID == "root" {
					r.latestRootMessage = previous
				}
				continue
			}
		}
		r.projections = append(r.projections, turn)
		r.lastAssistant[loopID] = len(r.projections) - 1
		for _, call := range turn.ToolCalls {
			r.toolTurns[call.ID] = len(r.projections) - 1
		}
		r.aliases[entryID] = len(r.projections) - 1
		if loopID == "root" {
			r.latestRootMessage = len(r.projections) - 1
		}
		if isNative {
			r.nativeToolTurns[turn.TurnID] = struct{}{}
		}
	}
	// Reapply pauses after all loops have been reduced. This is intentionally
	// limited to pauses that remain pending: an answer later in the selected
	// branch must not resurrect either side of an already-cleared pause.
	if reconcileChildren {
		for _, deferred := range r.deferredChildPauses {
			_, _, childTool, _ := NormalizeChildPause(deferred.payload, "")
			if childTool == "" {
				continue
			}
			_, childLoop, _, _ := NormalizeChildPause(deferred.payload, "")
			if r.answeredChild[childTool] {
				delete(r.pendingChild, childTool)
				// The root history can contain the answer before the separately
				// persisted child log.  In that order ClearChildPause has no child
				// projection to update, so finish the reconstructed child call here.
				// Preserve a real tool result if one was already attached; only a
				// pending/awaiting call needs the synthetic answer transition.
				if i, ok := r.toolTurns[childTool]; ok {
					r.touch(i)
					clearAnsweredChildPause(r.projections[i:i+1], childLoop, childTool, deferred.payload, b.displayNameResolver)
				}
				// An answer can precede the child_pause record in a recovered
				// snapshot. In that order applying the pause above may have marked the
				// parent Agent call awaiting again; clear only that matching call.
				if i, ok := r.toolTurns[deferred.parentTool]; ok {
					r.touch(i)
					clearPendingAskUserPause(r.projections[i:i+1], deferred.parentLoop, deferred.parentTool)
				}
				continue
			}
			if _, stillPending := r.pendingChild[childTool]; !stillPending {
				continue
			}
			var parentTurn, childTurn any
			if index, exists := r.lastAssistant[deferred.parentLoop]; exists && index >= 0 && index < len(r.projections) {
				parentTurn = r.touch(index)
			}
			if index, exists := r.lastAssistant[childLoop]; exists && index >= 0 && index < len(r.projections) {
				childTurn = r.touch(index)
			}
			ApplyChildPause(parentTurn, childTurn, deferred.parentLoop, deferred.parentTool, deferred.payload, b.displayNameResolver, r.pendingChild)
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
	// Detached annotations are intentionally applied after node reduction. This
	// mirrors Python's history dispatcher: timing records can refer to either
	// side of a folded native-provider turn, while follow-up metadata targets
	// the terminal root assistant turn.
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
				// User-chat spans only feed statistics folding, never the
				// projection contract.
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
			if r.latestRootMessage < 0 || r.latestRootMessage >= len(r.projections) {
				continue
			}
			latest := r.touch(r.latestRootMessage)
			if latest.Role != RoleAssistant || latest.TurnID != asString(data["assistant_entry_id"]) {
				continue
			}
			latest.PostChatFollowup = NormalizePostChatFollowup(data, latest.TurnID)
		}
	}
	// A root AskUserQuestion can be persisted without an explicit answer
	// annotation. Reapply the same awaiting state used by the live reducer.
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
			// AskUserQuestion arguments can be repaired by the tool-result
			// path (for example when the model emitted a JSON string instead
			// of an array).  Preserve the repaired questions when rebuilding
			// history, just as the Python projection does; otherwise the
			// question card silently comes back with an empty list after reload.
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

// Snapshot only containers that the reducer can mutate after publication.
// Scalar pointers and metadata replaced as a whole remain immutable.
func cloneHistoryTurn(turn TurnProjection) TurnProjection {
	copy := turn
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
