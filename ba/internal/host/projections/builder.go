package projections

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"sort"
	"strings"
	"sync/atomic"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/pycompat"
)

// STREAM_DELTA_FLUSH_INTERVAL is the default coalescing window used for text,
// thinking, tool-argument, and tool-result deltas.  It is a variable (rather
// than a hidden constant) so integration tests can document the chosen
// latency/CPU trade-off without changing the wire protocol.
const STREAM_DELTA_FLUSH_INTERVAL = 50 * time.Millisecond

// EventHook handles a special event that is intentionally outside this slice.
// #2211 registers the hook boundary but does not implement compaction,
// child-pause, notification, or tool-meta policy.  A later slice can register
// a handler without forking the ordinary reducer.
type EventHook func(*ProjectionBuilder, Event) ProjectionEventResult

// BuilderOptions configures a ProjectionBuilder.  All callbacks are optional;
// defaults are deterministic within one builder and safe for nil payloads.
type BuilderOptions struct {
	DisplayNameResolver func(string) string
	SequenceProvider    func() int
	// DeltaFlushInterval controls coalescing of streaming deltas.  A nil
	// value means the production default (50ms); a non-nil zero explicitly
	// disables coalescing.  The pointer is intentional: Go's zero value must
	// not silently turn an explicitly requested zero into the default.
	DeltaFlushInterval *time.Duration
	Clock              func() time.Time
	SpecialHooks       map[string]EventHook
}

// MemoryInjectPending is the in-memory counterpart of the memory:inject:done
// history annotation.  It is consumed only by the matching loop turn id when
// one is supplied; this prevents a pre-search turn from stealing the refs.
type MemoryInjectPending struct {
	TurnID string
	Refs   []MemoryRef
}

type streamBuffer struct {
	kind       string
	toolCallID string
	parts      []string
	state      *TurnState
}

type subagentRunStart struct {
	runID     string
	startedAt string
}

// ProjectionBuilder converts runtime events and persisted entries to the
// public TurnProjection/PatchEnvelope model.  The maps are exported on
// purpose: later projection slices and server adapters need to inspect the
// latest authoritative turn, but they must not mutate a second hidden state
// machine.
type ProjectionBuilder struct {
	ActiveTurns         map[string]*TurnState
	LastTurnIDs         map[string]string
	LatestTurns         map[string]*TurnProjection
	TurnsByID           map[string]*TurnProjection
	PendingMemoryInject map[string]MemoryInjectPending
	LoopDescriptions    map[string]string

	// ActiveCompactions and PendingChildPauses are reserved state slots for the
	// following projection slices.  Keeping them here makes bootstrap/reset
	// ownership explicit while this slice treats their events as no-ops.
	ActiveCompactions  map[string]map[string]any
	PendingChildPauses map[string]map[string]string

	displayNameResolver func(string) string
	sequenceProvider    func() int
	deltaFlushInterval  time.Duration
	clock               func() time.Time
	syntheticCounter    uint64
	streamBuffers       map[string]*streamBuffer
	streamBufferOrder   []string
	lastPatchAt         map[string]time.Time
	specialHooks        map[string]EventHook
	compactionTracker   *CompactionTracker
	activeSubagentRuns  map[string]subagentRunStart
}

// Builder is a concise alias used by new Go callers.
type Builder = ProjectionBuilder

// ProjectionHistoryBuilder is the name used by the earlier Go migration
// prototype.  Keep it as an alias so downstream slices can move to the new
// builder without a flag day.
type ProjectionHistoryBuilder = ProjectionBuilder

// NewBuilder constructs a reducer from options.
func NewBuilder(options BuilderOptions) *ProjectionBuilder {
	sequence := 0
	sequenceProvider := options.SequenceProvider
	if sequenceProvider == nil {
		sequenceProvider = func() int {
			sequence++
			return sequence
		}
	}
	displayName := options.DisplayNameResolver
	if displayName == nil {
		displayName = func(name string) string { return name }
	}
	interval := STREAM_DELTA_FLUSH_INTERVAL
	if options.DeltaFlushInterval != nil {
		interval = *options.DeltaFlushInterval
	}
	clock := options.Clock
	if clock == nil {
		clock = time.Now
	}
	hooks := make(map[string]EventHook, len(options.SpecialHooks))
	for name, hook := range options.SpecialHooks {
		if hook != nil {
			hooks[name] = hook
		}
	}
	builder := &ProjectionBuilder{
		ActiveTurns:         make(map[string]*TurnState),
		LastTurnIDs:         make(map[string]string),
		LatestTurns:         make(map[string]*TurnProjection),
		TurnsByID:           make(map[string]*TurnProjection),
		PendingMemoryInject: make(map[string]MemoryInjectPending),
		LoopDescriptions:    make(map[string]string),
		ActiveCompactions:   make(map[string]map[string]any),
		PendingChildPauses:  make(map[string]map[string]string),
		displayNameResolver: displayName,
		sequenceProvider:    sequenceProvider,
		deltaFlushInterval:  interval,
		clock:               clock,
		streamBuffers:       make(map[string]*streamBuffer),
		streamBufferOrder:   []string{},
		lastPatchAt:         make(map[string]time.Time),
		specialHooks:        hooks,
		compactionTracker:   NewCompactionTracker(),
		activeSubagentRuns:  make(map[string]subagentRunStart),
	}
	builder.ActiveCompactions = builder.compactionTracker.active
	return builder
}

// NewProjectionBuilder retains the constructor shape used by the Python
// adapter and the earlier Go rewrite prototype.
func NewProjectionBuilder(displayNameResolver func(string) string, sequenceProvider func() int) *ProjectionBuilder {
	return NewBuilder(BuilderOptions{
		DisplayNameResolver: displayNameResolver,
		SequenceProvider:    sequenceProvider,
		DeltaFlushInterval:  durationPtr(STREAM_DELTA_FLUSH_INTERVAL),
	})
}

// NewBuilderWithDeltaFlushInterval is a convenient explicit-duration
// constructor for adapters and tests.  Passing zero disables coalescing;
// callers that want the default can pass STREAM_DELTA_FLUSH_INTERVAL or use
// NewBuilder(BuilderOptions{}).
func NewBuilderWithDeltaFlushInterval(interval time.Duration, options BuilderOptions) *ProjectionBuilder {
	options.DeltaFlushInterval = durationPtr(interval)
	return NewBuilder(options)
}

func durationPtr(value time.Duration) *time.Duration { return &value }

// RegisterSpecialHook installs or replaces a handler for an event type.  An
// empty handler removes the hook.  This is the only extension point needed by
// the later compaction/child-pause/tool-meta PRs.
func (b *ProjectionBuilder) RegisterSpecialHook(eventType string, hook EventHook) {
	if b == nil {
		return
	}
	if b.specialHooks == nil {
		b.specialHooks = make(map[string]EventHook)
	}
	if hook == nil {
		delete(b.specialHooks, eventType)
		return
	}
	b.specialHooks[eventType] = hook
}

// OnEvent applies one event.  Invalid/unknown special events are deliberately
// no-ops in this slice; callers that need diagnostics can use OnEventWithError.
func (b *ProjectionBuilder) OnEvent(event Event) ProjectionEventResult {
	result, _ := b.OnEventWithError(event)
	return result
}

// OnEventData is a convenience for adapters that already decoded a wire
// event.  It accepts a nil payload and uses the current clock when timestamp
// is omitted.
func (b *ProjectionBuilder) OnEventData(eventType string, payload map[string]any, timestamp time.Time) ProjectionEventResult {
	return b.OnEvent(Event{Type: eventType, Payload: payload, Timestamp: timestamp})
}

// OnEventWithError is the checked form of OnEvent.  Ordinary malformed payload
// shapes are ignored to match Python's permissive event reducer; state and
// serialization errors are returned to the caller.
func (b *ProjectionBuilder) OnEventWithError(event Event) (ProjectionEventResult, error) {
	if b == nil {
		return nil, ErrInvalidState
	}
	if asString(event.Payload["kind"]) == event.Type {
		update, err := b.OnRecordWithError(event.Payload)
		if err != nil {
			return nil, err
		}
		if len(update.Projections) == 1 {
			return update.Projections[0], nil
		}
		if len(update.Projections) > 1 {
			return update.Projections, nil
		}
		return nil, nil
	}
	if event.Payload == nil {
		event.Payload = map[string]any{}
	}
	if event.Timestamp.IsZero() && event.Payload["durable"] != true {
		event.Timestamp = b.clock()
	}
	loopID := stringOrDefault(event.Payload["loop_name"], "root")

	if !isStreamDeltaEvent(event.Type, event.Payload) && event.Type != "llm:stream:reset" {
		b.applyStreamBuffer(loopID)
	}

	if hook := b.specialHooks[event.Type]; hook != nil {
		return hook(b, event), nil
	}
	if strings.HasPrefix(event.Type, "compaction:") {
		compactionID, valid := event.Payload["compaction_id"].(string)
		if !valid || compactionID == "" {
			return nil, nil
		}
		if b.compactionTracker == nil {
			b.compactionTracker = NewCompactionTracker()
			b.ActiveCompactions = b.compactionTracker.active
		}
		var turn *TurnProjection
		var err error
		sequence := 0
		if event.Payload["durable"] == true {
			sequence = b.compactionTracker.sequences[compactionID]
		}
		if sequence == 0 {
			sequence = b.nextSequence()
		}
		if event.Type == "compaction:start" {
			b.compactionTracker.sequences[compactionID] = sequence
		}
		if event.TimestampHasZone != nil {
			turn, err = b.compactionTracker.ProjectWithAwareness(
				event.Type, loopID, event.Timestamp, *event.TimestampHasZone,
				event.Payload, sequence,
			)
		} else {
			turn, err = b.compactionTracker.Project(
				event.Type, loopID, event.Timestamp,
				event.Payload, sequence,
			)
		}
		if event.Type == "compaction:end" || event.Type == "compaction:error" || event.Type == "compaction:abort" {
			delete(b.compactionTracker.sequences, compactionID)
		}
		if err != nil || turn == nil {
			return nil, err
		}
		b.rememberHistoricalProjection(turn)
		return *turn, nil
	}
	if event.Type == "loop:ask_user_answer" {
		return b.handleAskUserAnswer(loopID, event)
	}
	switch event.Type {
	case "subagent:timing":
		if run, ok := event.Payload["run"].(RunTiming); ok {
			parentCall := asString(event.Payload["parent_fork_tool_call_id"])
			if parentCall != "" {
				b.attachSubagentRun(parentCall, run)
				return b.collectLoopUpdates(event.Payload["durable"] == true, "root"), nil
			}
		}
		return nil, nil
	case "run_end":
		if asString(event.Payload["status"]) == "interrupted" {
			loops := map[string]bool{loopID: true}
			if loopID == "root" {
				for _, pause := range b.PendingChildPauses {
					loops[pause["child_loop_name"]], loops[pause["parent_loop_name"]] = true, true
				}
				clear(b.PendingChildPauses)
			}
			updates := []ProjectionEventResult{}
			for loop := range loops {
				if latest := b.LatestTurns[loop]; latest != nil {
					turn := cloneProjection(*latest)
					if interruptQuestionWait(&turn) {
						b.rememberProjection(loop, &turn)
						updates = append(updates, turn)
					}
				}
			}
			if len(updates) == 1 {
				return updates[0], nil
			}
			if len(updates) > 1 {
				return updates, nil
			}
			return nil, nil
		}
		if asString(event.Payload["status"]) != "waiting_for_input" {
			return nil, nil
		}
		pause := mapValue(event.Payload["pause_tool_data"])
		if pause == nil || mapValue(pause["source_loop"]) != nil || lastComponent(asString(pause["name"]), ":") != "AskUserQuestion" {
			return nil, nil
		}
		if latest := b.LatestTurns[loopID]; latest != nil {
			turn := cloneProjection(*latest)
			ApplyAskUserPauseToTurn(&turn, pause, asString(pause["tool_call_id"]), "", "", b.displayNameResolver)
			turn.Status = StatusCompleted
			if event.Payload["durable"] != true {
				turn.Sequence = b.nextSequence()
			} else {
				delete(b.ActiveTurns, loopID)
			}
			b.rememberProjection(loopID, &turn)
			return turn, nil
		}
		return nil, nil
	case "mode:change":
		turnID := asString(event.Payload["entry_id"])
		if turnID == "" {
			turnID = b.nextTurnID("mode_change")
		}
		return EmitMarker(
			turnID, b.nextSequence(), loopID, ContentModeChange,
			b.modeChangeContent(event.Payload["from"], event.Payload["to"]),
		), nil
	case "plan_status":
		data := mapValue(event.Payload["data"])
		turnID := firstNonEmpty(asString(event.Payload["id"]), b.nextTurnID("plan_status"))
		return EmitMarker(turnID, b.nextSequence(), loopID, ContentPlanStatus, planStatusContent(data)), nil
	case "context:entry":
		entry := mapValue(event.Payload["entry"])
		if entry == nil {
			return nil, nil
		}
		turn := BuildContextTurn(entry, b.nextSequence(), func() string {
			return b.nextTurnID("context")
		})
		if turn == nil {
			return nil, nil
		}
		return *turn, nil
	case "workspace:changed":
		if change := mapValue(event.Payload["workspace_change"]); change != nil {
			notificationID := asString(event.Payload["entry_id"])
			if notificationID == "" {
				notificationID = b.nextTurnID("workspace_change")
			}
			notification := b.workspaceChangeNotification(loopID, change, notificationID)
			if event.Payload["durable"] == true {
				return notification, nil
			}
			patch := b.workspaceChangedPatch(loopID, event.Payload)
			return []ProjectionEventResult{notification, patch}, nil
		}
		return b.workspaceChangedPatch(loopID, event.Payload), nil
	}
	if notification := b.specialNotification(event.Type, loopID, event.Payload); notification != nil {
		return *notification, nil
	}
	if event.Type == "loop:child_pause" && event.Payload["durable"] == true {
		return b.handleChildPause(loopID, b.ActiveTurns[loopID], event)
	}
	switch event.Type {
	case "memory:inject:done":
		b.consumeMemoryDone(loopID, event.Payload)
		return nil, nil
	case "memory:inject:none":
		delete(b.PendingMemoryInject, loopID)
		return nil, nil
	case "loop:turn":
		return b.startTurn(loopID, event), nil
	case "llm:first_token:delivered":
		return b.applyLateDelivery(loopID, event.Payload)
	case "llm:stream:reset":
		return b.resetStream(loopID)
	}

	state := b.ActiveTurns[loopID]
	if state == nil {
		if event.Type == "loop:tool_ui" {
			toolID := asString(event.Payload["tool_call_id"])
			ui := mapValue(event.Payload["ui"])
			if latest := b.LatestTurns[loopID]; latest != nil && toolID != "" && ui != nil {
				for _, call := range latest.ToolCalls {
					if call.ID == toolID {
						turn := cloneProjection(*latest)
						AttachToolUIToProjection(&turn, toolID, ui)
						turn.Sequence = b.nextSequence()
						b.rememberProjection(loopID, &turn)
						return turn, nil
					}
				}
			}
		}
		if event.Type == "chat:end" {
			delete(b.PendingMemoryInject, loopID)
		}
		return nil, nil
	}

	switch event.Type {
	case "llm:thinking:delta":
		b.applyFirstTokenTiming(state, event.Payload)
		return b.bufferDelta(state, "thinking", "", asString(event.Payload["content"]))
	case "llm:content:delta":
		b.applyFirstTokenTiming(state, event.Payload)
		return b.bufferDelta(state, "text", "", asString(event.Payload["content"]))
	case "llm:content:complete":
		replaceTextContent(state, asString(event.Payload["content"]))
		return b.syncPatch(state)
	case "tool:result:delta":
		return b.bufferDelta(state, "tool_result", asString(event.Payload["tool_call_id"]), asString(event.Payload["content"]))
	case "llm:tool_call:arguments:delta":
		b.applyFirstTokenTiming(state, event.Payload)
		return b.bufferDelta(state, "tool_args", asString(event.Payload["id"]), asString(event.Payload["arguments_delta"]))
	case "llm:tool_call:created":
		b.applyFirstTokenTiming(state, event.Payload)
		if _, hasDelta := event.Payload["arguments_delta"]; hasDelta {
			return b.bufferDelta(state, "tool_args", asString(event.Payload["id"]), asString(event.Payload["arguments_delta"]))
		}
		b.upsertToolCall(state, asString(event.Payload["id"]), toolNameFromPayload(event.Payload), toolArgumentsFromPayload(event.Payload))
		return b.syncPatch(state)
	case "llm:content:done":
		b.applyStreamTiming(state, event.Payload)
		return b.syncPatch(state)
	case "llm:response:done":
		state.ResponseDone = true
		b.applyStreamTiming(state, event.Payload)
		if model := optionalStringValue(event.Payload["model"]); model != nil {
			state.Model = model
		}
		if usage := mapValue(event.Payload["usage"]); usage != nil {
			state.Usage = cloneMapDeep(usage)
		}
		b.applyResponsePayload(state, event.Payload)
		if len(state.ToolCalls) == 0 {
			return b.finalize(loopID, StatusCompleted, event.Timestamp)
		}
		return b.syncPatch(state)
	case "tool:result:done":
		return b.handleToolResultDone(loopID, state, event)
	case "loop:tool_ui":
		if toolID := asString(event.Payload["tool_call_id"]); toolID != "" {
			AttachToolUIBlock(state, toolID, mapValue(event.Payload["ui"]))
		}
		return b.syncPatch(state)
	case "loop:child_pause":
		return b.handleChildPause(loopID, state, event)
	case "chat:end":
		return b.handleChatEnd(loopID, state, event)
	case "agent:end":
		return b.handleAgentEnd(loopID, state, event)
	default:
		return nil, nil
	}
}

func (b *ProjectionBuilder) consumeMemoryDone(loopID string, payload map[string]any) {
	refsRaw := anySlice(payload["memory_refs"])
	if len(refsRaw) == 0 {
		return
	}
	refs := make([]MemoryRef, 0, len(refsRaw))
	for _, raw := range refsRaw {
		m := mapValue(raw)
		if m == nil {
			continue
		}
		id, ok := integerValue(m["id"])
		if !ok {
			continue
		}
		refs = append(refs, MemoryRef{ID: id, ContentPreview: asString(m["content_preview"]), SkillName: optionalStringValue(m["skill_name"])})
	}
	if len(refs) > 0 {
		b.PendingMemoryInject[loopID] = MemoryInjectPending{TurnID: asString(payload["turn_id"]), Refs: refs}
	}
}

func (b *ProjectionBuilder) startTurn(loopID string, event Event) TurnProjection {
	turnID := asString(event.Payload["turn_id"])
	if turnID == "" {
		turnID = b.nextTurnID("turn:" + loopID)
	}
	var refs []MemoryRef
	if pending, ok := b.PendingMemoryInject[loopID]; ok {
		if pending.TurnID == "" || pending.TurnID == turnID {
			delete(b.PendingMemoryInject, loopID)
			turnID = firstNonEmpty(pending.TurnID, turnID)
			refs = cloneMemoryRefs(pending.Refs)
		}
	}
	contextWindow := 0
	if value, ok := integerValue(event.Payload["context_window"]); ok && value > 0 {
		contextWindow = value
	}
	state := NewTurnStateWithAwareness(turnID, loopID, optionalStringValue(event.Payload["model"]), contextWindow, refs, event.Timestamp, eventHasExplicitZone(event))
	b.ActiveTurns[loopID] = state
	b.LastTurnIDs[loopID] = turnID
	projection, err := state.Snapshot(b.nextSequence(), StatusStreaming, time.Time{})
	if err != nil {
		return TurnProjection{}
	}
	b.rememberProjection(loopID, &projection)
	return projection
}

func (b *ProjectionBuilder) applyLateDelivery(loopID string, payload map[string]any) (ProjectionEventResult, error) {
	targetID := asString(payload["turn_id"])
	if active := b.ActiveTurns[loopID]; active != nil && (targetID == "" || active.TurnID == targetID) {
		b.applyFirstTokenTiming(active, payload)
		return b.syncPatch(active)
	}
	var projection *TurnProjection
	if targetID != "" {
		projection = b.TurnsByID[targetID]
	} else {
		projection = b.LatestTurns[loopID]
	}
	duration, ok := numberFloat(payload["first_token_delivery_ms"])
	if projection == nil || projection.Role != RoleAssistant || !ok || duration < 0 {
		return nil, nil
	}
	copy := cloneProjection(*projection)
	copy.Sequence = b.nextSequence()
	copy.FirstTokenDeliveryMS = &duration
	b.TurnsByID[copy.TurnID] = &copy
	if latest := b.LatestTurns[copy.LoopID]; latest != nil && latest.TurnID == copy.TurnID {
		b.LatestTurns[copy.LoopID] = &copy
		b.LastTurnIDs[copy.LoopID] = copy.TurnID
	}
	return copy, nil
}

func (b *ProjectionBuilder) resetStream(loopID string) (ProjectionEventResult, error) {
	delete(b.streamBuffers, loopID)
	b.removeStreamBufferOrder(loopID)
	delete(b.lastPatchAt, loopID)
	state := b.ActiveTurns[loopID]
	if state == nil {
		return nil, nil
	}
	state.Blocks = []ContentBlock{}
	state.ToolCalls = []ToolCallProjection{}
	state.Usage = nil
	state.ResponseDone = false
	state.FirstTokenMS = nil
	state.StreamDurationMS = nil
	state.FirstTokenDeliveryMS = nil
	return b.syncPatch(state)
}

func (b *ProjectionBuilder) handleToolResultDone(loopID string, state *TurnState, event Event) (ProjectionEventResult, error) {
	toolCallID := asString(event.Payload["tool_call_id"])
	result := valueOr(event.Payload["content"], "")
	rawDuration := event.Payload["duration_ms"]
	duration := roundedNonNegativeIntPtr(rawDuration)
	var parallel *bool
	if value, ok := event.Payload["ran_in_parallel"].(bool); ok {
		parallel = &value
	}
	status := ToolStatusFromResult(result)
	if event.Payload["_tool_pending"] == true {
		status = ToolPending
	}
	if pycompat.Truthy(event.Payload["is_error"]) || pycompat.Truthy(event.Payload["error"]) {
		status = ToolError
	}
	if text, ok := result.(string); ok {
		result = MaybeEnrichAskUserResult(
			toolNameForState(state, toolCallID),
			text,
			SourceLoopFor(loopID, b.LoopDescriptions),
		)
	}
	var startedAt *string
	if value, ok := event.Payload["started_at"].(string); ok {
		startedAt = &value
	}
	ApplyToolResult(state, toolCallID, result, status, duration, parallel, startedAt)
	applyToolEvidence(state.ToolCalls, toolCallID, event.Payload["evidence"], status)
	if b.shouldFinalizeAfterToolResults(state) {
		return b.finalize(loopID, StatusCompleted, event.Timestamp)
	}
	return b.syncPatch(state)
}

func (b *ProjectionBuilder) handleChildPause(loopID string, state *TurnState, event Event) (ProjectionEventResult, error) {
	pausePayload := mapValue(event.Payload["pause_tool_data"])
	if pausePayload == nil {
		if state == nil {
			return nil, nil
		}
		return b.syncPatch(state)
	}
	normalizedPause, childLoopName, childToolCallID, description := NormalizeChildPause(event.Payload, loopID)
	pending := b.PendingChildPauses[childToolCallID]
	parentLoopName := asString(event.Payload["parent_loop_name"])
	if parentLoopName == "" && pending != nil {
		parentLoopName = pending["parent_loop_name"]
	}
	if parentLoopName == "" {
		parentLoopName = "root"
	}
	parentToolCallID := asString(event.Payload["parent_fork_tool_call_id"])
	if parentToolCallID == "" && pending != nil {
		parentToolCallID = pending["parent_tool_call_id"]
	}
	if childLoopName == "" && pending != nil {
		childLoopName = pending["child_loop_name"]
	}
	if childLoopName == "" {
		childLoopName = loopID
	}
	if description == "" && pending != nil {
		description = pending["description"]
	}
	if childToolCallID == "" {
		return b.syncPatch(state)
	}
	normalizedPause["child_loop_name"] = childLoopName
	normalizedPause["tool_call_id"] = childToolCallID
	if description != "" {
		normalizedPause["source_loop"] = map[string]any{"name": childLoopName, "description": description}
	}
	if description != "" {
		b.LoopDescriptions[childLoopName] = description
	}
	childTurn := b.ActiveTurns[childLoopName]
	if childTurn == nil && loopID == childLoopName {
		childTurn = state
	}
	var childProjection any
	if childTurn != nil {
		childProjection = childTurn
	} else {
		childProjection = b.LatestTurns[childLoopName]
	}
	parentTurn := any(nil)
	if active := b.ActiveTurns[parentLoopName]; active != nil {
		parentTurn = active
	} else if latest := b.LatestTurns[parentLoopName]; latest != nil {
		parentTurn = latest
	}
	ApplyChildPause(parentTurn, childProjection, parentLoopName, parentToolCallID, normalizedPause, b.displayNameResolver, b.PendingChildPauses)
	updates := b.collectLoopUpdates(event.Payload["durable"] == true, loopID, parentLoopName, childLoopName)
	return updates, nil
}

func (b *ProjectionBuilder) handleAskUserAnswer(loopID string, event Event) (ProjectionEventResult, error) {
	toolCallID := asString(event.Payload["tool_call_id"])
	parentLoopID := ""
	if pending := b.PendingChildPauses[toolCallID]; pending != nil {
		parentLoopID = pending["parent_loop_name"]
	}
	ClearChildPause(toolCallID, b.PendingChildPauses,
		func(loop string) any {
			if active := b.ActiveTurns[loop]; active != nil {
				return active
			}
			return b.LatestTurns[loop]
		},
		func(loop string) any {
			if active := b.ActiveTurns[loop]; active != nil {
				return active
			}
			return b.LatestTurns[loop]
		},
	)
	ClearAskUserPause(func() any {
		if active := b.ActiveTurns[loopID]; active != nil {
			return active
		}
		return b.LatestTurns[loopID]
	}(), toolCallID)
	entryID, _ := event.Payload["entry_id"].(string)
	updates := b.collectLoopUpdates(event.Payload["durable"] == true, loopID, parentLoopID)
	if entryID == "" {
		return updates, nil
	}
	var clientRequestID *string
	if value, ok := event.Payload["client_request_id"].(string); ok {
		clientRequestID = stringPointerOrNil(value)
	}
	answer := mapValue(event.Payload["answer_data"])
	if answer == nil {
		answer = map[string]any{}
	}
	marker := b.answerMarker(entryID, loopID, toolCallID, answer, clientRequestID, event)
	if updates == nil {
		return marker, nil
	}
	if list, ok := updates.([]ProjectionEventResult); ok {
		return append(list, marker), nil
	}
	return []ProjectionEventResult{updates, marker}, nil
}

func (b *ProjectionBuilder) answerMarker(id, loopID, toolID string, answer map[string]any, clientID *string, event Event) TurnProjection {
	marker := HistoryMarker(id, b.nextSequence(), loopID, ContentAskUserAnswer, answer, stringPointerOrNil(toolID))
	marker.ClientRequestID = clientID
	if timestamp := asString(event.Payload["timestamp"]); timestamp != "" {
		marker.StartedAt = &timestamp
	} else if !event.Timestamp.IsZero() {
		started := event.Timestamp.Format("2006-01-02T15:04:05.000000-07:00")
		marker.StartedAt = &started
	}
	return marker
}

func stringPointerOrNil(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

func (b *ProjectionBuilder) handleAgentEnd(loopID string, state *TurnState, event Event) (ProjectionEventResult, error) {
	ok := agentOK(event.Payload)
	b.settleSubagentRun(loopID, event.Payload)
	if !ok {
		b.dropIncompleteToolCalls(state)
	}
	description := optionalStringValue(event.Payload["description"])
	skillID := optionalStringValue(event.Payload["skill_id"])
	title := "agent"
	if description != nil {
		title = *description
	} else if skillID != nil {
		title = *skillID
	}
	metadata := map[string]any{
		"skill_id": skillIDValue(skillID), "description": skillIDValue(description),
		"parent_fork_tool_call_id": skillIDValue(optionalStringValue(event.Payload["parent_fork_tool_call_id"])), "ok": ok,
	}
	if runStatus, valid := event.Payload["run_status"].(string); valid {
		metadata["run_status"] = runStatus
	}
	state.Blocks = append(state.Blocks, BuildSystemNotificationBlock(
		"agent:end", map[bool]string{true: "done", false: "error"}[ok], "Agent: "+title,
		optionalStringValue(event.Payload["error"]), metadata,
	))
	status := StatusCompleted
	if !ok {
		status = StatusFailed
	}
	return b.finalize(loopID, status, event.Timestamp)
}

func (b *ProjectionBuilder) settleSubagentRun(loopID string, payload map[string]any) {
	started, ok := b.activeSubagentRuns[loopID]
	if ok {
		delete(b.activeSubagentRuns, loopID)
	}
	runID := loopID
	var startedAt *string
	if ok {
		value := started.startedAt
		startedAt = &value
		runID = started.runID
	} else {
		if value, hasValue := payload["run_started_at"].(string); hasValue && value != "" {
			startedAt = &value
		}
		if value, hasValue := payload["run_id"].(string); hasValue && value != "" {
			runID = value
		}
	}
	status := "completed"
	if value, hasValue := payload["run_status"].(string); hasValue && runStatusIsKnown(value) {
		status = value
	} else if !agentOK(payload) {
		status = "failed"
	}
	parentToolCallID := ""
	if value, hasValue := payload["parent_fork_tool_call_id"].(string); hasValue {
		parentToolCallID = value
	}
	b.attachSubagentRun(parentToolCallID, RunTiming{
		RunID:      runID,
		Scope:      "subagent",
		LoopID:     loopID,
		StartedAt:  startedAt,
		DurationMS: roundedNonNegativeIntPtr(payload["run_duration_ms"]),
		Status:     status,
	})
}

func runStatusIsKnown(value string) bool {
	switch value {
	case "completed", "failed", "cancelled", "paused", "incomplete":
		return true
	}
	return false
}

func runTimingFromAnnotation(annotation, data map[string]any) (RunTiming, string, bool) {
	runID := asString(data["run_id"])
	scope := asString(data["scope"])
	if runID == "" || (scope != "chat" && scope != "subagent") {
		return RunTiming{}, "", false
	}
	status := "incomplete"
	if raw := stringOrDefault(data["status"], "completed"); runStatusIsKnown(raw) {
		status = raw
	}
	var startedAt *string
	if value, ok := data["started_at"].(string); ok && value != "" {
		startedAt = &value
	}
	return RunTiming{
		RunID:      runID,
		Scope:      scope,
		LoopID:     firstNonEmpty(asString(annotation["loop_name"]), asString(data["loop_id"]), "root"),
		StartedAt:  startedAt,
		DurationMS: roundedNonNegativeIntPtr(data["duration_ms"]),
		Status:     status,
	}, asString(data["parent_fork_tool_call_id"]), true
}

func (b *ProjectionBuilder) attachSubagentRun(parentToolCallID string, run RunTiming) {
	if parentToolCallID == "" {
		return
	}
	for _, state := range b.ActiveTurns {
		for i := range state.ToolCalls {
			if state.ToolCalls[i].ID == parentToolCallID {
				state.ToolCalls[i].SubagentRuns = upsertSubagentRun(state.ToolCalls[i].SubagentRuns, run)
				break
			}
		}
	}
	seen := make(map[*TurnProjection]bool, len(b.LatestTurns)+len(b.TurnsByID))
	for _, projection := range b.LatestTurns {
		appendRunToProjection(projection, parentToolCallID, run, seen)
	}
	for _, projection := range b.TurnsByID {
		appendRunToProjection(projection, parentToolCallID, run, seen)
	}
}

func appendRunToProjection(projection *TurnProjection, parentToolCallID string, run RunTiming, seen map[*TurnProjection]bool) {
	if projection == nil || seen[projection] {
		return
	}
	seen[projection] = true
	for i := range projection.ToolCalls {
		if projection.ToolCalls[i].ID == parentToolCallID {
			projection.ToolCalls[i].SubagentRuns = upsertSubagentRun(projection.ToolCalls[i].SubagentRuns, run)
			return
		}
	}
}

func upsertSubagentRun(runs []RunTiming, run RunTiming) []RunTiming {
	for i := range runs {
		if runs[i].RunID == run.RunID {
			runs[i] = run
			return runs
		}
	}
	return append(runs, run)
}

func (b *ProjectionBuilder) modeChangeContent(from, to any) map[string]string {
	content := make(map[string]string, 2)
	if from != nil && asString(from) != "" {
		content["from"] = asString(from)
	}
	if to != nil && asString(to) != "" {
		content["to"] = asString(to)
	}
	return content
}

func (b *ProjectionBuilder) workspaceChangedPatch(loopID string, payload map[string]any) PatchEnvelope {
	sequence := b.nextSequence()
	data := map[string]any{}
	workspaceChanged := map[string]any{
		"tool_call_id": valueOrStringPointer(payload["tool_call_id"]),
		"tool_name":    nil,
	}
	if toolName := toolNameFromPayload(payload); toolName != "" {
		workspaceChanged["tool_name"] = toolName
	}
	if change := mapValue(payload["workspace_change"]); change != nil {
		if path := optionalStringValue(change["to"]); path != nil {
			workspaceChanged["workspace_path"] = *path
		}
	}
	if raw, ok := payload["paths"].([]any); ok {
		paths := make([]string, 0, len(raw))
		for _, item := range raw {
			if path, ok := item.(string); ok && path != "" {
				paths = append(paths, path)
			}
		}
		if len(paths) > 0 {
			workspaceChanged["paths"] = paths
		}
	}
	data["workspace_changed"] = workspaceChanged
	turnID := b.LastTurnIDs[loopID]
	if turnID == "" {
		turnID = b.nextTurnID("workspace:" + loopID)
	}
	if state := b.ActiveTurns[loopID]; state != nil {
		turn, err := state.Snapshot(sequence, StatusStreaming, time.Time{})
		if err == nil {
			b.LastTurnIDs[loopID] = turn.TurnID
			data["turn"] = turn
			turnID = turn.TurnID
		}
	}
	return PatchEnvelope{
		Sequence:  sequence,
		TurnID:    turnID,
		LoopID:    loopID,
		PatchType: "workspace_changed",
		Data:      data,
	}
}

func (b *ProjectionBuilder) workspaceChangeNotification(loopID string, change map[string]any, turnID string) TurnProjection {
	source := asString(change["source"])
	projectName := strings.TrimSpace(asString(change["project_name"]))
	oldPath := strings.TrimSpace(asString(change["from"]))
	newPath := strings.TrimSpace(asString(change["to"]))
	filesCopied := 0
	if value, ok := integerValue(change["files_copied"]); ok {
		filesCopied = value
	}
	title := "工作目录已切换"
	detail := fmt.Sprintf("工作目录已从 %s 切换到 %s。后续工作将在新目录进行。", oldPath, newPath)
	if source == "cli:blade" && projectName != "" {
		title = fmt.Sprintf("项目「%s」已创建", projectName)
		copyNote := "已原地使用当前文件夹。"
		if filesCopied != 0 {
			copyNote = fmt.Sprintf("已复制 %d 项当前文件。", filesCopied)
		}
		detail = fmt.Sprintf("%s 后续工作将在 %s 进行。", copyNote, newPath)
	}
	return BuildSystemNotificationTurn(
		b.nextSequence(), turnID, loopID, "workspace_change", "done", title,
		stringPointerOrNil(detail), cloneMapDeep(change),
	)
}

func valueOrStringPointer(value any) any {
	if value == nil {
		return nil
	}
	if text, ok := value.(string); ok {
		if text == "" {
			return nil
		}
		return text
	}
	return asString(value)
}

func toolNameForState(state *TurnState, toolCallID string) string {
	if state == nil {
		return ""
	}
	for _, call := range state.ToolCalls {
		if call.ID == toolCallID {
			return call.ToolName
		}
	}
	return ""
}

func (b *ProjectionBuilder) collectLoopUpdates(preserveSequence bool, loopIDs ...string) ProjectionEventResult {
	seen := make(map[string]bool)
	updates := make([]ProjectionEventResult, 0, len(loopIDs))
	for _, loopID := range loopIDs {
		if loopID == "" || seen[loopID] {
			continue
		}
		seen[loopID] = true
		if active := b.ActiveTurns[loopID]; active != nil {
			if update, err := b.syncPatch(active); err == nil && update != nil {
				updates = append(updates, update)
			}
			continue
		}
		if latest := b.LatestTurns[loopID]; latest != nil {
			copy := cloneProjection(*latest)
			if !preserveSequence {
				copy.Sequence = b.nextSequence()
			}
			b.LatestTurns[loopID] = &copy
			b.TurnsByID[copy.TurnID] = &copy
			updates = append(updates, copy)
		}
	}
	if len(updates) == 0 {
		return nil
	}
	if len(updates) == 1 {
		return updates[0]
	}
	return updates
}

func (b *ProjectionBuilder) handleChatEnd(loopID string, state *TurnState, event Event) (ProjectionEventResult, error) {
	status := stringOrDefault(event.Payload["status"], "completed")
	askPause := false
	if pauseToolData := mapValue(event.Payload["pause_tool_data"]); pauseToolData != nil {
		pauseName := asString(pauseToolData["name"])
		sourceLoop := mapValue(pauseToolData["source_loop"])
		if sourceLoop != nil {
			childLoopName := asString(sourceLoop["name"])
			description := asString(sourceLoop["description"])
			if childLoopName != "" && description != "" {
				b.LoopDescriptions[childLoopName] = description
			}
			if status == "paused" && childLoopName != "" {
				askPause = true
				ApplyChildPause(
					state,
					b.ActiveTurns[childLoopName],
					loopID,
					asString(pauseToolData["parent_fork_tool_call_id"]),
					pauseToolData,
					b.displayNameResolver,
					b.PendingChildPauses,
				)
			}
		} else if status == "paused" && lastComponent(pauseName, ":") == "AskUserQuestion" {
			askPause = true
			ApplyAskUserPauseToTurn(
				state,
				pauseToolData,
				asString(pauseToolData["tool_call_id"]),
				"",
				"",
				b.displayNameResolver,
			)
		}
	}
	var final TurnStatus
	switch status {
	case "completed":
		final = StatusCompleted
	case "paused":
		final = StatusPaused
	case "failed":
		final = StatusFailed
	case "interrupted":
		final = StatusInterrupted
	default:
		return nil, nil
	}
	if askPause {
		final = StatusCompleted
	}
	if final == StatusFailed && !state.ResponseDone {
		b.dropIncompleteToolCalls(state)
	}
	return b.finalize(loopID, final, event.Timestamp)
}

func (b *ProjectionBuilder) applyResponsePayload(state *TurnState, payload map[string]any) {
	for _, raw := range mapSlice(payload["tool_calls"]) {
		function := mapValue(raw["function"])
		b.upsertToolCall(state, asString(raw["id"]), asString(function["name"]), asString(function["arguments"]))
	}
	if !applyResponseBlockOrder(state, payload["response_blocks"]) && payloadHas(payload, "content") {
		replaceTextContent(state, extractContentText(payload["content"]))
	}
}

func (b *ProjectionBuilder) upsertToolCall(state *TurnState, id, name, arguments string) {
	upsertToolCall(state, id, name, arguments, b.displayNameResolver, func() string { return b.nextTurnID("tool") })
}

func (b *ProjectionBuilder) applyFirstTokenTiming(state *TurnState, payload map[string]any) {
	if state.FirstTokenMS == nil {
		state.FirstTokenMS = roundedNonNegativeIntPtr(payload["first_token_ms"])
	}
	if state.FirstTokenDeliveryMS == nil {
		if n, ok := numberFloat(payload["first_token_delivery_ms"]); ok && n >= 0 {
			state.FirstTokenDeliveryMS = &n
		}
	}
}

func (b *ProjectionBuilder) applyStreamTiming(state *TurnState, payload map[string]any) {
	if value := roundedNonNegativeIntPtr(payload["first_token_ms"]); value != nil {
		state.FirstTokenMS = value
	}
	if value := roundedNonNegativeIntPtr(payload["stream_duration_ms"]); value != nil {
		state.StreamDurationMS = value
	}
	if value, ok := payload["started_at"].(string); ok && value != "" {
		state.ModelStartedAt = &value
	}
	if value := roundedNonNegativeIntPtr(payload["duration_ms"]); value != nil {
		state.ModelDurationMS = value
	}
}

func (b *ProjectionBuilder) bufferDelta(state *TurnState, kind, toolCallID, delta string) (ProjectionEventResult, error) {
	if state == nil || delta == "" {
		return nil, nil
	}
	buffer := b.streamBuffers[state.LoopID]
	if buffer != nil && (buffer.state != state || buffer.kind != kind || buffer.toolCallID != toolCallID) {
		b.applyStreamBuffer(state.LoopID)
		buffer = nil
	}
	if buffer == nil {
		buffer = &streamBuffer{state: state, kind: kind, toolCallID: toolCallID}
		b.streamBuffers[state.LoopID] = buffer
		b.streamBufferOrder = append(b.streamBufferOrder, state.LoopID)
	}
	buffer.parts = append(buffer.parts, delta)
	now := b.clock()
	last := b.lastPatchAt[state.LoopID]
	if b.deltaFlushInterval > 0 && !last.IsZero() && now.Sub(last) < b.deltaFlushInterval {
		return nil, nil
	}
	return b.syncPatch(state)
}

func (b *ProjectionBuilder) applyStreamBuffer(loopID string) {
	buffer := b.streamBuffers[loopID]
	if buffer == nil {
		return
	}
	delete(b.streamBuffers, loopID)
	b.removeStreamBufferOrder(loopID)
	merged := strings.Join(buffer.parts, "")
	switch buffer.kind {
	case "tool_args":
		appendToolCallArguments(buffer.state, buffer.toolCallID, merged)
	case "tool_result":
		AppendToolResultDelta(buffer.state, buffer.toolCallID, merged)
	default:
		appendTextBlock(buffer.state, contentBlockType(buffer.kind), merged)
	}
}

func (b *ProjectionBuilder) removeStreamBufferOrder(loopID string) {
	for i, candidate := range b.streamBufferOrder {
		if candidate != loopID {
			continue
		}
		copy(b.streamBufferOrder[i:], b.streamBufferOrder[i+1:])
		b.streamBufferOrder = b.streamBufferOrder[:len(b.streamBufferOrder)-1]
		return
	}
}

// HasPendingDeltas reports whether a flush timer should be scheduled.
func (b *ProjectionBuilder) HasPendingDeltas() bool {
	return b != nil && len(b.streamBuffers) > 0
}

// FlushPendingDeltas applies all buffered fragments and returns patches for
// turns that are still streaming.
func (b *ProjectionBuilder) FlushPendingDeltas() []PatchEnvelope {
	if b == nil {
		return nil
	}
	patches := make([]PatchEnvelope, 0, len(b.streamBuffers))
	order := append([]string(nil), b.streamBufferOrder...)
	for _, loopID := range order {
		buffer := b.streamBuffers[loopID]
		if buffer == nil {
			continue
		}
		if b.ActiveTurns[loopID] == buffer.state {
			if patch, err := b.syncPatch(buffer.state); err == nil {
				if envelope, ok := patch.(PatchEnvelope); ok {
					patches = append(patches, envelope)
				}
			}
		} else {
			b.applyStreamBuffer(loopID)
		}
	}
	return patches
}

func (b *ProjectionBuilder) syncPatch(state *TurnState) (ProjectionEventResult, error) {
	b.applyStreamBuffer(state.LoopID)
	sequence := b.nextSequence()
	turn, err := state.Snapshot(sequence, StatusStreaming, time.Time{})
	if err != nil {
		return nil, err
	}
	b.rememberProjection(state.LoopID, &turn)
	b.lastPatchAt[state.LoopID] = b.clock()
	return PatchEnvelope{Sequence: sequence, TurnID: state.TurnID, LoopID: state.LoopID, PatchType: "sync", Data: map[string]any{"turn": turn}}, nil
}

func (b *ProjectionBuilder) finalize(loopID string, status TurnStatus, finishedAt time.Time) (ProjectionEventResult, error) {
	b.applyStreamBuffer(loopID)
	delete(b.lastPatchAt, loopID)
	state := b.ActiveTurns[loopID]
	if state == nil {
		return nil, nil
	}
	delete(b.ActiveTurns, loopID)
	turn, err := state.Finalize(b.nextSequence(), status, finishedAt)
	if err != nil {
		return nil, err
	}
	b.rememberProjection(loopID, &turn)
	b.LastTurnIDs[loopID] = turn.TurnID
	return turn, nil
}

func (b *ProjectionBuilder) rememberProjection(loopID string, projection *TurnProjection) {
	if projection == nil {
		return
	}
	copy := cloneProjection(*projection)
	b.LatestTurns[loopID] = &copy
	b.TurnsByID[copy.TurnID] = &copy
	b.LastTurnIDs[loopID] = copy.TurnID
}

func (b *ProjectionBuilder) rememberHistoricalProjection(projection *TurnProjection) {
	if projection == nil {
		return
	}
	copy := cloneProjection(*projection)
	b.TurnsByID[copy.TurnID] = &copy
}

func isMutableAssistantTurn(turn *TurnProjection) bool {
	if turn == nil || turn.Role != RoleAssistant || turn.Kind != KindMessage {
		return false
	}
	for _, block := range turn.Blocks {
		switch block.Type {
		case ContentModeChange, ContentPlanStatus, ContentAskUserAnswer:
			return false
		}
	}
	return true
}

func (b *ProjectionBuilder) shouldFinalizeAfterToolResults(state *TurnState) bool {
	if len(state.ToolCalls) == 0 {
		return true
	}
	for _, call := range state.ToolCalls {
		if call.Status == ToolPending {
			return false
		}
	}
	for _, call := range state.ToolCalls {
		if _, pause := PauseToolNames[call.ToolName]; pause {
			return false
		}
	}
	return true
}

func (b *ProjectionBuilder) dropIncompleteToolCalls(state *TurnState) {
	if state.ResponseDone {
		return
	}
	state.ToolCalls = nil
	filtered := state.Blocks[:0]
	for _, block := range state.Blocks {
		if block.Type != ContentToolUse {
			filtered = append(filtered, block)
		}
	}
	state.Blocks = filtered
}

func (b *ProjectionBuilder) nextSequence() int {
	if b == nil || b.sequenceProvider == nil {
		return 0
	}
	return b.sequenceProvider()
}

func (b *ProjectionBuilder) nextTurnID(prefix string) string {
	if b == nil {
		return prefix + ":0"
	}
	n := atomic.AddUint64(&b.syntheticCounter, 1)
	var random [8]byte
	if _, err := rand.Read(random[:]); err != nil {
		return fmt.Sprintf("%s:%d", prefix, n)
	}
	return fmt.Sprintf("%s:%d:%s", prefix, n, hex.EncodeToString(random[:]))
}

// FromHistory rebuilds ordinary message/tool turns.  The variadic branch tip
// keeps both `FromHistory(store)` and `FromHistory(store, tip)` source forms
// valid while the store adapter remains intentionally IO-free.
func (b *ProjectionBuilder) FromHistory(store any, branchTip ...*string) ([]TurnProjection, error) {
	entries, allEntries, annotations, branchSelected, err := historyEntries(store, firstBranchTip(branchTip))
	if err != nil {
		return nil, err
	}
	entries = mergeChildContinuations(entries, allEntries, branchSelected)
	return b.buildTurnsFromEntries(entries, annotations)
}

// FromHistoryWithEvents returns the same derived socket notifications as
// OnRecordWithError, alongside the visible history turns.
func (b *ProjectionBuilder) FromHistoryWithEvents(store any, branchTip ...*string) ([]TurnProjection, []Event, error) {
	entries, allEntries, annotations, branchSelected, err := historyEntries(store, firstBranchTip(branchTip))
	if err != nil {
		return nil, nil, err
	}
	entries = mergeChildContinuations(entries, allEntries, branchSelected)
	turns, err := b.buildTurnsFromEntries(entries, annotations)
	if err != nil {
		return nil, nil, err
	}
	var uiEvents []Event
	for _, entry := range entries {
		for _, event := range EventsFromRecord(entry) {
			if isRecordUIEvent(event.Type) {
				uiEvents = append(uiEvents, event)
			}
		}
	}
	return turns, uiEvents, nil
}

// Bootstrap rebuilds latest-turn indexes from history and resets transient
// state.  It does not write history or install routes.
func (b *ProjectionBuilder) Bootstrap(store any, branchTip ...*string) error {
	if b == nil {
		return ErrInvalidState
	}
	b.resetTransientState()
	tip := firstBranchTip(branchTip)
	turns, err := b.FromHistory(store, tip)
	if err != nil {
		return err
	}
	entries, allEntries, _, branchSelected, entriesErr := historyEntries(store, tip)
	if entriesErr == nil {
		b.PendingChildPauses = CollectPendingChildPauses(mergeChildContinuations(entries, allEntries, branchSelected))
	}
	for i := range turns {
		turn := cloneProjection(turns[i])
		b.TurnsByID[turn.TurnID] = &turn
		if !isMutableAssistantTurn(&turn) {
			continue
		}
		b.LatestTurns[turn.LoopID] = &turn
		b.LastTurnIDs[turn.LoopID] = turn.TurnID
	}
	return nil
}

func (b *ProjectionBuilder) resetTransientState() {
	b.ActiveTurns = make(map[string]*TurnState)
	b.LastTurnIDs = make(map[string]string)
	b.LatestTurns = make(map[string]*TurnProjection)
	b.TurnsByID = make(map[string]*TurnProjection)
	b.PendingMemoryInject = make(map[string]MemoryInjectPending)
	b.LoopDescriptions = make(map[string]string)
	b.ActiveCompactions = make(map[string]map[string]any)
	b.PendingChildPauses = make(map[string]map[string]string)
	b.compactionTracker = NewCompactionTracker()
	b.ActiveCompactions = b.compactionTracker.active
	b.streamBuffers = make(map[string]*streamBuffer)
	b.streamBufferOrder = []string{}
	b.lastPatchAt = make(map[string]time.Time)
	b.activeSubagentRuns = make(map[string]subagentRunStart)
}

// BuildTurnsFromHistory is the function-style compatibility API used by
// handler packages that do not need a builder method.
func BuildTurnsFromHistory(builder *ProjectionBuilder, store any, branchTip ...*string) ([]TurnProjection, error) {
	if builder == nil {
		builder = NewBuilder(BuilderOptions{})
	}
	return builder.FromHistory(store, firstBranchTip(branchTip))
}

// ProjectionHistoryStore is the preferred adapter contract.  The method is
// deliberately small so sessions/history readers can implement it without
// importing the projection package.
type ProjectionHistoryStore interface {
	Entries(branchTip *string) ([]map[string]any, error)
}

func (b *ProjectionBuilder) buildTurnsFromEntries(entries []map[string]any, detachedAnnotations ...[]map[string]any) ([]TurnProjection, error) {
	reducer := NewHistoryReducer(b)
	var annotations []map[string]any
	if len(detachedAnnotations) > 0 {
		annotations = detachedAnnotations[0]
	}
	if err := reducer.Append(entries, annotations); err != nil {
		return nil, err
	}
	return reducer.Turns(), nil
}

// NewHistoryReducer builds the shared durable reducer from the selected snapshot.
func (b *ProjectionBuilder) NewHistoryReducer(store any) (*HistoryReducer, error) {
	entries, all, annotations, selected, err := historyEntries(store, nil)
	if err != nil {
		return nil, err
	}
	reducer := NewHistoryReducer(b)
	if err = reducer.Append(mergeChildContinuations(entries, all, selected), annotations); err != nil {
		return nil, err
	}
	return reducer, nil
}

func clearPendingAskUserPause(projections []TurnProjection, loopID, toolCallID string) {
	if toolCallID == "" {
		return
	}
	for index := len(projections) - 1; index >= 0; index-- {
		turn := &projections[index]
		if loopID != "" && turn.LoopID != loopID {
			continue
		}
		for _, call := range turn.ToolCalls {
			if call.ID != toolCallID {
				continue
			}
			if call.Status == ToolPending || call.Status == ToolAwaitingAnswer || call.Status == "" {
				ClearAskUserPause(turn, toolCallID)
			}
			return
		}
	}
}

func clearAnsweredChildPause(projections []TurnProjection, loopID, toolCallID string, pausePayload map[string]any, displayNameResolver func(string) string) {
	if toolCallID == "" {
		return
	}
	for index := len(projections) - 1; index >= 0; index-- {
		turn := &projections[index]
		if loopID != "" && turn.LoopID != loopID {
			continue
		}
		callIndex := -1
		for i := range turn.ToolCalls {
			if turn.ToolCalls[i].ID == toolCallID {
				callIndex = i
				break
			}
		}
		if callIndex < 0 {
			continue
		}
		call := &turn.ToolCalls[callIndex]
		if call.Status == ToolPending || call.Status == ToolAwaitingAnswer || call.Status == "" {
			if call.Result == nil && !hasToolResultBlock(turn, toolCallID) {
				pauseData, resolvedLoop, _, description := NormalizeChildPause(pausePayload, loopID)
				ApplyChildPauseToChild(turn, pauseData, resolvedLoop, toolCallID, description, displayNameResolver)
			}
			ClearAskUserPause(turn, toolCallID)
		}
		return
	}
}

func hasToolResultBlock(turn *TurnProjection, toolCallID string) bool {
	if turn == nil || toolCallID == "" {
		return false
	}
	for _, block := range turn.Blocks {
		if block.Type == ContentToolResult && block.ToolCallID != nil && *block.ToolCallID == toolCallID {
			return true
		}
	}
	return false
}

func historyEntries(store any, branchTip *string) ([]map[string]any, []map[string]any, []map[string]any, bool, error) {
	if store == nil {
		return nil, nil, nil, false, errors.New("projection history store is nil")
	}
	branchSelected := branchTip != nil
	methodBacked := historyEntriesMethodBacked(store)
	if branchTip == nil {
		if !methodBacked {
			if provider, ok := activeBranchTipProvider(store); ok {
				branchTip = provider
				branchSelected = snapshotHasBranchControl(store)
			}
		}
	}
	if branchTip == nil && methodBacked {
		branchSelected = true
		if provider, ok := store.(interface{ BranchSelectionExplicit() bool }); ok {
			branchSelected = provider.BranchSelectionExplicit()
		}
	}
	primary, err := invokeEntries(store, "Entries", branchTip)
	if err != nil {
		return nil, nil, nil, branchSelected, err
	}
	all, _ := invokeEntries(store, "AllEntries", nil)
	if len(all) == 0 {
		all, _ = cloneEntries(primary)
	}
	if children, err := subagentEntries(store); err == nil && len(children) > 0 {
		all = appendUniqueEntries(all, children...)
	}
	annotations, annotationErr := invokeEntries(store, "Annotations", nil)
	if annotationErr != nil {
		annotations = detachedAnnotations(all)
	} else if len(annotations) == 0 {
		annotations = detachedAnnotations(all)
	}
	return primary, all, annotations, branchSelected, nil
}

func historyEntriesMethodBacked(store any) bool {
	if _, ok := store.(ProjectionHistoryStore); ok {
		return true
	}
	value := reflect.ValueOf(store)
	if !value.IsValid() {
		return false
	}
	if (value.Kind() == reflect.Pointer || value.Kind() == reflect.Interface) && value.IsNil() {
		return false
	}
	return value.MethodByName("Entries").IsValid()
}

func snapshotHasBranchControl(store any) bool {
	entries, err := invokeEntries(store, "AllEntries", nil)
	if err != nil {
		return false
	}
	for _, entry := range entries {
		if stringOrDefault(entry["kind"], "") == "rewind_marker" {
			return true
		}
		if active, present := entry["activate_branch"].(bool); present && !active {
			return true
		}
	}
	return false
}

func activeBranchTipProvider(store any) (*string, bool) {
	value := reflect.ValueOf(store)
	if !value.IsValid() {
		return nil, false
	}
	switch value.Kind() {
	case reflect.Chan, reflect.Func, reflect.Interface, reflect.Map, reflect.Pointer, reflect.Slice:
		if value.IsNil() {
			return nil, false
		}
	}
	provider, ok := store.(interface{ ActiveBranchTip() *string })
	if !ok {
		return nil, false
	}
	tip := provider.ActiveBranchTip()
	if tip == nil {
		empty := ""
		return &empty, true
	}
	return tip, true
}

func appendUniqueEntries(dst []map[string]any, extra ...map[string]any) []map[string]any {
	seen := make(map[string]struct{}, len(dst)+len(extra))
	for _, entry := range dst {
		if id := asString(entry["id"]); id != "" {
			seen[id] = struct{}{}
		}
	}
	for _, entry := range extra {
		if id := asString(entry["id"]); id != "" {
			if _, exists := seen[id]; exists {
				continue
			}
			seen[id] = struct{}{}
		}
		dst = append(dst, entry)
	}
	return dst
}

func subagentEntries(store any) ([]map[string]any, error) {
	value := reflect.ValueOf(store)
	for value.IsValid() && (value.Kind() == reflect.Pointer || value.Kind() == reflect.Interface) {
		if value.IsNil() {
			return nil, nil
		}
		value = value.Elem()
	}
	if !value.IsValid() || value.Kind() != reflect.Struct {
		return nil, nil
	}
	field := value.FieldByName("Subagents")
	if !field.IsValid() || !field.CanInterface() || field.Kind() != reflect.Map || field.IsNil() {
		return nil, nil
	}
	keys := field.MapKeys()
	sort.Slice(keys, func(i, j int) bool { return fmt.Sprint(keys[i].Interface()) < fmt.Sprint(keys[j].Interface()) })
	result := make([]map[string]any, 0)
	for _, key := range keys {
		entries, err := normalizeEntries(field.MapIndex(key).Interface())
		if err != nil {
			return nil, err
		}
		result = append(result, entries...)
	}
	return result, nil
}

func invokeEntries(store any, methodName string, branchTip *string) ([]map[string]any, error) {
	if methodName == "AllEntries" {
		if method := reflect.ValueOf(store).MethodByName(methodName); method.IsValid() {
			return invokeReflectedEntries(store, methodName, nil)
		}
		if entries, ok, err := structFieldEntries(store, "AllEntries", branchTip); ok {
			return entries, err
		}
		if entries, ok, err := structFieldEntries(store, "Entries", branchTip); ok {
			return entries, err
		}
		return nil, fmt.Errorf("history store does not implement %s", methodName)
	}
	if methodName == "Annotations" {
		if direct, ok := store.(interface {
			Annotations() ([]map[string]any, error)
		}); ok {
			return direct.Annotations()
		}
		if direct, ok := store.(interface{ Annotations() []map[string]any }); ok {
			return cloneEntries(direct.Annotations())
		}
		if method := reflect.ValueOf(store).MethodByName(methodName); method.IsValid() {
			return invokeReflectedEntries(store, methodName, nil)
		}
		if entries, ok, err := structFieldEntries(store, "Annotations", nil); ok {
			return entries, err
		}
		return nil, fmt.Errorf("history store does not implement %s", methodName)
	}
	if direct, ok := store.(ProjectionHistoryStore); ok {
		return direct.Entries(branchTip)
	}
	if slice, ok := store.([]map[string]any); ok {
		entries, err := cloneEntries(slice)
		if err != nil {
			return nil, err
		}
		return applyBranchTip(entries, branchTip), nil
	}
	method := reflect.ValueOf(store).MethodByName(methodName)
	if !method.IsValid() {
		value := reflect.ValueOf(store)
		for value.Kind() == reflect.Pointer {
			if value.IsNil() {
				return nil, errors.New("nil projection history store")
			}
			value = value.Elem()
		}
		if value.IsValid() && value.Kind() == reflect.Struct {
			fieldName := "Entries"
			if methodName == "Annotations" {
				fieldName = "Annotations"
			} else if methodName == "AllEntries" {
				fieldName = "AllEntries"
			}
			field := value.FieldByName(fieldName)
			if field.IsValid() && field.CanInterface() {
				entries, err := normalizeEntries(field.Interface())
				if err != nil {
					return nil, err
				}
				return applyBranchTip(entries, branchTip), nil
			}
			if methodName == "AllEntries" {
				field = value.FieldByName("Entries")
				if field.IsValid() && field.CanInterface() {
					entries, err := normalizeEntries(field.Interface())
					if err != nil {
						return nil, err
					}
					return applyBranchTip(entries, branchTip), nil
				}
			}
		}
		return nil, fmt.Errorf("history store does not implement %s", methodName)
	}
	return invokeReflectedEntries(store, methodName, branchTip)
}

func structFieldEntries(store any, fieldName string, branchTip *string) ([]map[string]any, bool, error) {
	value := reflect.ValueOf(store)
	for value.IsValid() && value.Kind() == reflect.Pointer {
		if value.IsNil() {
			return nil, true, errors.New("nil projection history store")
		}
		value = value.Elem()
	}
	if !value.IsValid() || value.Kind() != reflect.Struct {
		return nil, false, nil
	}
	field := value.FieldByName(fieldName)
	if !field.IsValid() || !field.CanInterface() {
		return nil, false, nil
	}
	entries, err := normalizeEntries(field.Interface())
	if err != nil {
		return nil, true, err
	}
	return applyBranchTip(entries, branchTip), true, nil
}

func invokeReflectedEntries(store any, methodName string, branchTip *string) ([]map[string]any, error) {
	method := reflect.ValueOf(store).MethodByName(methodName)
	if !method.IsValid() {
		return nil, fmt.Errorf("history store does not implement %s", methodName)
	}
	typeOf := method.Type()
	if typeOf.NumIn() > 1 {
		return nil, fmt.Errorf("history store %s has unsupported signature", methodName)
	}
	args := []reflect.Value{}
	if typeOf.NumIn() == 1 {
		argType := typeOf.In(0)
		if branchTip == nil {
			args = append(args, reflect.Zero(argType))
		} else {
			value := reflect.ValueOf(branchTip)
			switch {
			case value.Type().AssignableTo(argType):
				args = append(args, value)
			case value.Elem().IsValid() && value.Elem().Type().AssignableTo(argType):
				args = append(args, value.Elem())
			case argType.Kind() == reflect.String:
				args = append(args, reflect.ValueOf(*branchTip).Convert(argType))
			default:
				args = append(args, reflect.Zero(argType))
			}
		}
	}
	results := method.Call(args)
	if len(results) == 0 {
		return nil, nil
	}
	if len(results) > 1 {
		errorValue := results[1]
		if isNilableKind(errorValue.Kind()) && errorValue.IsNil() {
			errorValue = reflect.Value{}
		}
		if errorValue.IsValid() && errorValue.CanInterface() {
			if err, ok := errorValue.Interface().(error); ok && err != nil {
				return nil, err
			}
		}
	}
	if !results[0].IsValid() || !results[0].CanInterface() {
		return nil, nil
	}
	return normalizeEntries(results[0].Interface())
}

func isNilableKind(kind reflect.Kind) bool {
	switch kind {
	case reflect.Chan, reflect.Func, reflect.Interface, reflect.Map, reflect.Pointer, reflect.Slice:
		return true
	default:
		return false
	}
}

func detachedAnnotations(entries []map[string]any) []map[string]any {
	result := make([]map[string]any, 0)
	for _, entry := range entries {
		kind := stringOrDefault(entry["kind"], "")
		if kind == "turn_timing" || kind == "post_chat_followup" || kind == "run_timing" || kind == "turn_error" {
			result = append(result, cloneMapDeep(entry))
		}
	}
	return result
}

func applyBranchTip(entries []map[string]any, branchTip *string) []map[string]any {
	if branchTip == nil {
		return entries
	}
	tip := *branchTip
	if tip == "" {
		return []map[string]any{}
	}
	byID := make(map[string]map[string]any, len(entries))
	for _, entry := range entries {
		if id := asString(entry["id"]); id != "" {
			byID[id] = entry
		}
	}
	chain := make([]map[string]any, 0)
	visited := make(map[string]struct{})
	for current := tip; current != ""; {
		if _, seen := visited[current]; seen {
			break
		}
		visited[current] = struct{}{}
		entry := byID[current]
		if entry == nil {
			return []map[string]any{}
		}
		chain = append(chain, entry)
		current = asString(entry["parent_id"])
	}
	for i, j := 0, len(chain)-1; i < j; i, j = i+1, j-1 {
		chain[i], chain[j] = chain[j], chain[i]
	}
	return chain
}

func normalizeEntries(value any) ([]map[string]any, error) {
	items := anySlice(value)
	if items == nil {
		return nil, fmt.Errorf("history entries have unsupported type %T", value)
	}
	result := make([]map[string]any, 0, len(items))
	for _, item := range items {
		m, err := entryMap(item)
		if err != nil {
			return nil, err
		}
		if m != nil {
			result = append(result, m)
		}
	}
	return result, nil
}

func entryMap(value any) (map[string]any, error) {
	if m := mapValue(value); m != nil {
		return m, nil
	}
	data, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	var result map[string]any
	if err := decoder.Decode(&result); err != nil {
		return nil, err
	}
	return result, nil
}

func cloneEntries(entries []map[string]any) ([]map[string]any, error) {
	result := make([]map[string]any, 0, len(entries))
	for _, entry := range entries {
		result = append(result, cloneMapDeep(entry))
	}
	return result, nil
}

func mergeChildContinuations(primary, all []map[string]any, branchSelected ...bool) []map[string]any {
	if len(all) == 0 {
		return primary
	}
	strictBranch := len(branchSelected) > 0 && branchSelected[0]
	childLoops := make(map[string]struct{})
	associatedLoops := make(map[string]struct{})
	primaryIDs := make(map[string]struct{})
	primaryWithoutIDs := make(map[string]struct{})
	rootForkCalls := make(map[string]struct{})
	pausedChildLoops := make(map[string]struct{})
	entryByID := make(map[string]map[string]any, len(all))
	for _, entry := range all {
		if id := asString(entry["id"]); id != "" {
			entryByID[id] = entry
		}
	}
	for _, entry := range primary {
		id := asString(entry["id"])
		if id != "" {
			primaryIDs[id] = struct{}{}
		} else if encoded, err := json.Marshal(entry); err == nil {
			primaryWithoutIDs[string(encoded)] = struct{}{}
		}
		loop := stringOrDefault(entry["loop_name"], "root")
		if loop != "root" {
			childLoops[loop] = struct{}{}
			associatedLoops[loop] = struct{}{}
		}
		if loop == "root" {
			for _, call := range historyToolCalls(entry) {
				if callID := asString(call["id"]); callID != "" {
					rootForkCalls[callID] = struct{}{}
				}
			}
		}
		if childLoop, parentFork := childPauseAssociation(entry); childLoop != "" {
			pausedChildLoops[childLoop] = struct{}{}
			associatedLoops[childLoop] = struct{}{}
			if parentFork != "" {
				rootForkCalls[parentFork] = struct{}{}
			}
		}
	}
	if len(childLoops) == 0 {
		for _, entry := range all {
			if id := asString(entry["id"]); id != "" {
				if _, exists := primaryIDs[id]; exists {
					continue
				}
			}
			loop := stringOrDefault(entry["loop_name"], "root")
			if loop != "root" {
				associated := !strictBranch
				if strictBranch {
					_, paused := pausedChildLoops[loop]
					associated = paused || childEntryAttachedToRoot(entry, entryByID, primaryIDs, rootForkCalls)
				}
				if associated {
					childLoops[loop] = struct{}{}
					associatedLoops[loop] = struct{}{}
				}
			}
		}
	}
	included := make(map[string]struct{}, len(primaryIDs))
	for id := range primaryIDs {
		included[id] = struct{}{}
	}
	merged := make([]map[string]any, 0, len(all))
	for _, entry := range all {
		id := asString(entry["id"])
		parent := asString(entry["parent_id"])
		loop := stringOrDefault(entry["loop_name"], "root")
		_, isPrimary := primaryIDs[id]
		if id == "" {
			if encoded, err := json.Marshal(entry); err == nil {
				_, isPrimary = primaryWithoutIDs[string(encoded)]
			}
		}
		_, child := childLoops[loop]
		_, parentIncluded := included[parent]
		rootlessChild := child && parent == ""
		_, associated := associatedLoops[loop]
		if !isPrimary && !(child && (parentIncluded || (rootlessChild && associated))) &&
			!associatedRuntimeRecord(entry, primaryIDs, rootForkCalls) {
			continue
		}
		merged = append(merged, entry)
		if id != "" {
			included[id] = struct{}{}
		}
	}
	return merged
}

func associatedRuntimeRecord(entry map[string]any, primaryIDs, rootForkCalls map[string]struct{}) bool {
	kind := asString(entry["kind"])
	var parentTip, parentCall string
	switch kind {
	case "loop_started":
		spec := mapValue(entry["loop_spec"])
		parentTip, parentCall = asString(spec["parent_tip"]), asString(spec["parent_tool_call_id"])
	case "loop_ended":
		parentTip, parentCall = asString(entry["parent_tip"]), asString(entry["parent_fork_tool_call_id"])
	case "child_pause":
		parentTip = asString(entry["parent_tip"])
		parentCall = asString(mapValue(entry["data"])["parent_fork_tool_call_id"])
	case "workflow_run_started", "workflow_run_ended", "workflow_step":
		parentTip = asString(entry["parent_tip"])
	default:
		return false
	}
	if _, ok := primaryIDs[parentTip]; parentTip != "" && ok {
		return true
	}
	_, ok := rootForkCalls[parentCall]
	return parentCall != "" && ok
}

func historyToolCalls(entry map[string]any) []map[string]any {
	message := mapValue(entry["message"])
	if message == nil {
		return nil
	}
	return mapSlice(message["tool_calls"])
}

func childPauseAssociation(entry map[string]any) (childLoop, parentFork string) {
	if stringOrDefault(entry["kind"], "") != "child_pause" {
		return "", ""
	}
	data := mapValue(entry["data"])
	if data == nil {
		return "", ""
	}
	parentFork = asString(data["parent_fork_tool_call_id"])
	payload := mapValue(data["pause_tool_data"])
	if payload == nil {
		payload = data
	}
	childLoop = asString(data["child_loop_name"])
	if childLoop == "" {
		childLoop = asString(payload["child_loop_name"])
	}
	if childLoop == "" {
		source := mapValue(payload["source_loop"])
		if source == nil {
			source = mapValue(data["source_loop"])
		}
		childLoop = asString(source["name"])
	}
	return childLoop, parentFork
}

func childEntryParentForkID(entry map[string]any) string {
	if value := asString(entry["_parent_fork_tool_call_id"]); value != "" {
		return value
	}
	message := mapValue(entry["message"])
	if message == nil {
		return ""
	}
	if value := asString(message["_parent_fork_tool_call_id"]); value != "" {
		return value
	}
	return asString(message["parent_fork_tool_call_id"])
}

func childEntryAttachedToRoot(entry map[string]any, byID map[string]map[string]any, primaryIDs map[string]struct{}, rootForkCalls map[string]struct{}) bool {
	if fork := childEntryParentForkID(entry); fork != "" {
		if _, ok := rootForkCalls[fork]; ok {
			return true
		}
	}
	current := asString(entry["parent_id"])
	visited := map[string]struct{}{}
	for current != "" {
		if _, ok := primaryIDs[current]; ok {
			return true
		}
		if _, seen := visited[current]; seen {
			break
		}
		visited[current] = struct{}{}
		parent := byID[current]
		if parent == nil {
			break
		}
		if fork := childEntryParentForkID(parent); fork != "" {
			if _, ok := rootForkCalls[fork]; ok {
				return true
			}
		}
		current = asString(parent["parent_id"])
	}
	return false
}

func visibleHistoryEntries(store any, branchTip *string) ([]map[string]any, error) {
	primary, all, _, branchSelected, err := historyEntries(store, branchTip)
	if err != nil {
		return nil, err
	}
	return mergeChildContinuations(primary, all, branchSelected), nil
}

// VisibleHistoryEntries is the exported adapter used by future handlers.
func VisibleHistoryEntries(store any, branchTip *string) ([]map[string]any, error) {
	return visibleHistoryEntries(store, branchTip)
}

func firstBranchTip(tips []*string) *string {
	if len(tips) == 0 {
		return nil
	}
	return tips[0]
}

func cloneProjection(turn TurnProjection) TurnProjection {
	data, err := json.Marshal(turn)
	if err != nil {
		return turn
	}
	var copy TurnProjection
	if err := json.Unmarshal(data, &copy); err != nil {
		return turn
	}
	return copy
}

func cloneMemoryRefs(refs []MemoryRef) []MemoryRef {
	if refs == nil {
		return nil
	}
	result := make([]MemoryRef, len(refs))
	copy(result, refs)
	for i := range result {
		if refs[i].SkillName != nil {
			v := *refs[i].SkillName
			result[i].SkillName = &v
		}
	}
	return result
}

func memoryRefsFromAny(value any) []MemoryRef {
	items := anySlice(value)
	if items == nil {
		return nil
	}
	refs := make([]MemoryRef, 0, len(items))
	for _, item := range items {
		m := mapValue(item)
		if m == nil {
			continue
		}
		id, ok := integerValue(m["id"])
		if !ok {
			continue
		}
		refs = append(refs, MemoryRef{ID: id, ContentPreview: asString(m["content_preview"]), SkillName: optionalStringValue(m["skill_name"])})
	}
	return refs
}

func isStreamDeltaEvent(eventType string, payload map[string]any) bool {
	if eventType == "llm:thinking:delta" || eventType == "llm:content:delta" || eventType == "tool:result:delta" || eventType == "llm:tool_call:arguments:delta" {
		return true
	}
	return eventType == "llm:tool_call:created" && payloadHas(payload, "arguments_delta")
}

func contentBlockType(kind string) ContentBlockType {
	if kind == "thinking" {
		return ContentThinking
	}
	return ContentText
}

func payloadHas(payload map[string]any, key string) bool {
	_, ok := payload[key]
	return ok
}

func stringOrDefault(value any, fallback string) string {
	if value == nil {
		return fallback
	}
	if text := asString(value); text != "" {
		return text
	}
	return fallback
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

func toolNameFromPayload(payload map[string]any) string {
	if function := mapValue(payload["function"]); function != nil {
		return asString(function["name"])
	}
	return asString(payload["tool_name"])
}

func toolArgumentsFromPayload(payload map[string]any) string {
	if function := mapValue(payload["function"]); function != nil {
		return asString(function["arguments"])
	}
	return ""
}

func integerValue(value any) (int, bool) {
	n, ok := numberFloat(value)
	if !ok || n != float64(int(n)) {
		return 0, false
	}
	return int(n), true
}

func extractContentText(value any) string {
	if text, ok := value.(string); ok {
		return text
	}
	if items := anySlice(value); items != nil {
		var out strings.Builder
		for _, item := range items {
			m := mapValue(item)
			if m != nil && asString(m["type"]) == "text" {
				out.WriteString(asString(m["text"]))
			}
		}
		return out.String()
	}
	return asString(value)
}

func hasExplicitZone(value time.Time) bool {
	if value.IsZero() {
		return false
	}
	return value.Location() != time.Local
}

func eventHasExplicitZone(event Event) bool {
	if event.TimestampHasZone != nil {
		return *event.TimestampHasZone
	}
	return hasExplicitZone(event.Timestamp)
}

func applyToolEvidence(calls []ToolCallProjection, id string, evidence any, status ToolCallStatus) {
	for i := range calls {
		if calls[i].ID == id {
			// Evidence is filtered by the runner; completed nested calls survive an enclosing error.
			if (status == ToolDone || status == ToolError) && (calls[i].Status == ToolDone || calls[i].Status == ToolError) {
				calls[i].Evidence = evidence
			}
			return
		}
	}
}
