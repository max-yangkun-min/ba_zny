package projections

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"reflect"
	"strings"
	"sync/atomic"
	"time"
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
	return &ProjectionBuilder{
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
	}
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

// NewProjectionHistoryBuilder is the legacy constructor spelling retained for
// adapters that were written against the prototype.
func NewProjectionHistoryBuilder(displayNameResolver func(string) string, sequenceProvider func() int) *ProjectionBuilder {
	return NewProjectionBuilder(displayNameResolver, sequenceProvider)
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
	if event.Payload == nil {
		event.Payload = map[string]any{}
	}
	if event.Timestamp.IsZero() {
		event.Timestamp = b.clock()
	}
	loopID := stringOrDefault(event.Payload["loop_name"], "root")

	// Flush a contiguous delta stream before any event that can observe or
	// replace state.  Reset is special: its buffered fragments are discarded.
	if !isStreamDeltaEvent(event.Type, event.Payload) && event.Type != "llm:stream:reset" {
		b.applyStreamBuffer(loopID)
	}

	if hook := b.specialHooks[event.Type]; hook != nil {
		return hook(b, event), nil
	}
	if strings.HasPrefix(event.Type, "compaction:") {
		return nil, nil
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
	}

	state := b.ActiveTurns[loopID]
	if state == nil {
		if event.Type == "chat:end" {
			delete(b.PendingMemoryInject, loopID)
		}
		// Special notification/marker events intentionally have no behavior in
		// this slice.  A registered hook above can handle them.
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
	case "chat:end":
		return b.handleChatEnd(loopID, state, event)
	default:
		// tool start/approval and all special branches are intentionally left
		// for their dedicated issue.  They do not mutate ordinary turns here.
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
	// A delivery acknowledgement can arrive while the turn is still active.
	// Update the authoritative TurnState first; mutating only the last snapshot
	// loses the metric on the next content/tool patch or finalization.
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
	// An acknowledgement may refer to an older finalized turn after a newer
	// turn has started.  Keep the historical index fresh, but never move the
	// loop's current/latest pointer backwards.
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
	if truthyValue(event.Payload["is_error"]) || truthyValue(event.Payload["error"]) {
		status = ToolError
	}
	ApplyToolResult(state, toolCallID, result, status, duration, parallel)
	if b.shouldFinalizeAfterToolResults(state) {
		return b.finalize(loopID, StatusCompleted, event.Timestamp)
	}
	return b.syncPatch(state)
}

func (b *ProjectionBuilder) handleChatEnd(loopID string, state *TurnState, event Event) (ProjectionEventResult, error) {
	status := stringOrDefault(event.Payload["status"], "completed")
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
	// Map iteration order is deliberately randomized by Go.  Preserve the
	// arrival order of independent loops so a trailing flush cannot reorder
	// Socket.IO patches relative to their source events.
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

func (b *ProjectionBuilder) applyStreamTimingToLatest(loopID string, duration float64) {
	if latest := b.LatestTurns[loopID]; latest != nil {
		latest.FirstTokenDeliveryMS = &duration
	}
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
	entries, allEntries, annotations, err := historyEntries(store, firstBranchTip(branchTip))
	if err != nil {
		return nil, err
	}
	entries = mergeChildContinuations(entries, allEntries)
	return b.buildTurnsFromEntries(entries, annotations)
}

// Bootstrap rebuilds latest-turn indexes from history and resets transient
// state.  It does not write history or install routes.
func (b *ProjectionBuilder) Bootstrap(store any, branchTip ...*string) error {
	if b == nil {
		return ErrInvalidState
	}
	b.resetTransientState()
	turns, err := b.FromHistory(store, firstBranchTip(branchTip))
	if err != nil {
		return err
	}
	// History rebuild is pure; bootstrap additionally publishes the latest
	// projection per loop so live events can continue from the same state.
	for i := range turns {
		turn := cloneProjection(turns[i])
		b.LatestTurns[turn.LoopID] = &turn
		b.TurnsByID[turn.TurnID] = &turn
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
	b.streamBuffers = make(map[string]*streamBuffer)
	b.streamBufferOrder = []string{}
	b.lastPatchAt = make(map[string]time.Time)
}

// BuildTurnsFromHistory is the function-style compatibility API used by
// handler packages that do not need a builder method.
func BuildTurnsFromHistory(builder *ProjectionBuilder, store any, branchTip ...*string) ([]TurnProjection, error) {
	if builder == nil {
		builder = NewBuilder(BuilderOptions{})
	}
	return builder.FromHistory(store, firstBranchTip(branchTip))
}

func BootstrapBuilderState(builder *ProjectionBuilder, store any, branchTip ...*string) error {
	if builder == nil {
		return ErrInvalidState
	}
	return builder.Bootstrap(store, firstBranchTip(branchTip))
}

// ProjectionHistoryStore is the preferred adapter contract.  The method is
// deliberately small so sessions/history readers can implement it without
// importing the projection package.
type ProjectionHistoryStore interface {
	Entries(branchTip *string) ([]map[string]any, error)
}

func (b *ProjectionBuilder) buildTurnsFromEntries(entries []map[string]any, detachedAnnotations ...[]map[string]any) ([]TurnProjection, error) {
	projections := make([]TurnProjection, 0, len(entries))
	lastAssistant := make(map[string]int)
	pendingMemory := make(map[string]MemoryInjectPending)
	nativeToolTurns := make(map[string]struct{})
	aliases := make(map[string]int)
	latestRootMessage := -1
	var annotations []map[string]any
	if len(detachedAnnotations) > 0 {
		annotations = detachedAnnotations[0]
	}
	for _, entry := range entries {
		kind := stringOrDefault(entry["kind"], "message")
		if kind == "memory_inject" {
			loopID := stringOrDefault(entry["loop_name"], "root")
			if data := mapValue(entry["data"]); data != nil {
				refs := memoryRefsFromAny(data["memory_refs"])
				if len(refs) > 0 {
					pendingMemory[loopID] = MemoryInjectPending{TurnID: asString(data["turn_id"]), Refs: refs}
				}
			}
			continue
		}
		if kind == "context" {
			contextTurn := BuildContextTurn(entry, b.nextSequence(), func() string {
				return b.nextTurnID("context")
			})
			if contextTurn != nil {
				insertedAt := len(projections)
				projections = append(projections, *contextTurn)
				// The reducer keeps indexes for the most recent assistant turn;
				// inserting a visible Context turn must shift those indexes or a
				// following tool result would attach to the wrong projection.
				for loop, index := range lastAssistant {
					if index >= insertedAt {
						lastAssistant[loop] = index + 1
					}
				}
				for id, index := range aliases {
					if index >= insertedAt {
						aliases[id] = index + 1
					}
				}
				if latestRootMessage >= insertedAt {
					latestRootMessage++
				}
			}
			continue
		}
		if kind != "" && kind != "message" && kind != "tool_result" {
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
			if index, ok := lastAssistant[loopID]; ok && index < len(projections) {
				result := valueOr(data["content"], "")
				duration := roundedNonNegativeIntPtr(data["duration_ms"])
				var parallel *bool
				if value, ok := data["ran_in_parallel"].(bool); ok {
					parallel = &value
				}
				AttachToolResultToProjection(&projections[index], asString(data["tool_call_id"]), result, duration, parallel, truthyValue(data["is_error"]))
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
			if index, ok := lastAssistant[loopID]; ok && index < len(projections) {
				result := valueOr(message["content"], "")
				// Persisted tool messages use Python's explicit int() cast,
				// which truncates toward zero; live tool-result events use
				// round() in handleToolResultDone below.
				duration := truncatedNonNegativeIntPtr(message["_duration_ms"])
				var parallel *bool
				if value, ok := message["_ran_in_parallel"].(bool); ok {
					parallel = &value
				}
				AttachToolResultToProjection(&projections[index], asString(message["tool_call_id"]), result, duration, parallel, truthyValue(message["_error"]))
			}
			continue
		}
		if role == "user" {
			delete(lastAssistant, loopID)
			delete(pendingMemory, loopID)
			display := valueOr(message["_display_content"], valueOr(message["content"], ""))
			turn := TurnProjection{ID: entryID, Sequence: b.nextSequence(), TurnID: entryID, LoopID: loopID, Kind: KindMessage, Role: RoleUser, Status: StatusCompleted, Blocks: []ContentBlock{{Type: ContentText, Content: display}}, ToolCalls: []ToolCallProjection{}, DurationMS: 0, StartedAt: optionalStringValue(entry["timestamp"]), ClientRequestID: optionalStringValue(entry["client_request_id"])}
			projections = append(projections, turn)
			aliases[entryID] = len(projections) - 1
			if loopID == "root" {
				latestRootMessage = len(projections) - 1
			}
			continue
		}
		if role == "system" {
			// Persisted system messages (for example the reaper reason for
			// forcibly stopping a runaway session) are user-visible history.
			// Keep them as completed system turns instead of dropping them via
			// the assistant-only branch below.
			content := valueOr(message["content"], "")
			turn := TurnProjection{ID: entryID, Sequence: b.nextSequence(), TurnID: entryID, LoopID: loopID, Kind: KindMessage, Role: RoleSystem, Status: StatusCompleted, Blocks: []ContentBlock{{Type: ContentText, Content: content}}, ToolCalls: []ToolCallProjection{}, DurationMS: 0, StartedAt: optionalStringValue(entry["timestamp"])}
			projections = append(projections, turn)
			aliases[entryID] = len(projections) - 1
			continue
		}
		if role != "assistant" {
			continue
		}
		refs := []MemoryRef(nil)
		if pending, ok := pendingMemory[loopID]; ok && (pending.TurnID == "" || pending.TurnID == entryID) {
			delete(pendingMemory, loopID)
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
		if previous, ok := lastAssistant[loopID]; ok && previous == len(projections)-1 && projections[previous].TurnID != "" {
			if _, native := nativeToolTurns[projections[previous].TurnID]; native {
				merged := &projections[previous]
				merged.Blocks = append(merged.Blocks, turn.Blocks...)
				merged.ToolCalls = append(merged.ToolCalls, turn.ToolCalls...)
				merged.Status = turn.Status
				if turn.DurationMS != 0 {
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
				if len(turn.MemoryRefs) > 0 {
					merged.MemoryRefs = cloneMemoryRefs(turn.MemoryRefs)
				}
				oldID := merged.TurnID
				merged.ID, merged.TurnID = turn.ID, turn.TurnID
				delete(nativeToolTurns, oldID)
				aliases[entryID] = previous
				if isNative {
					nativeToolTurns[merged.TurnID] = struct{}{}
				}
				if loopID == "root" {
					latestRootMessage = previous
				}
				continue
			}
		}
		projections = append(projections, turn)
		lastAssistant[loopID] = len(projections) - 1
		aliases[entryID] = len(projections) - 1
		if loopID == "root" {
			latestRootMessage = len(projections) - 1
		}
		if isNative {
			nativeToolTurns[turn.TurnID] = struct{}{}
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
		case "turn_timing":
			turnID := asString(data["turn_id"])
			index, ok := aliases[turnID]
			if !ok || index < 0 || index >= len(projections) {
				continue
			}
			duration, ok := numberFloat(data["first_token_delivery_ms"])
			if !ok || duration < 0 || math.IsNaN(duration) || math.IsInf(duration, 0) {
				continue
			}
			projections[index].FirstTokenDeliveryMS = &duration
		case "post_chat_followup":
			if latestRootMessage < 0 || latestRootMessage >= len(projections) {
				continue
			}
			latest := &projections[latestRootMessage]
			if latest.Role != RoleAssistant || latest.TurnID != asString(data["assistant_entry_id"]) {
				continue
			}
			latest.PostChatFollowup = NormalizePostChatFollowup(data, latest.TurnID)
		}
	}
	return projections, nil
}

func historyEntries(store any, branchTip *string) ([]map[string]any, []map[string]any, []map[string]any, error) {
	if store == nil {
		return nil, nil, nil, errors.New("projection history store is nil")
	}
	// A file-backed sessions.History is an immutable flat snapshot.  Unlike a
	// live HistoryStore it cannot answer Entries(nil) from an in-memory cursor,
	// so recover the cursor encoded by rewind_marker/activate_branch records
	// before invoking the legacy field adapter.  Keep an explicitly supplied tip
	// authoritative (including an explicit empty tip).
	if branchTip == nil {
		// A method-based store owns branch selection itself.  The optional
		// snapshot hint is only for legacy field/slice adapters (notably
		// sessions.History), whose Entries method is absent.
		if _, methodStore := store.(ProjectionHistoryStore); !methodStore {
			if provider, ok := activeBranchTipProvider(store); ok {
				branchTip = provider
			}
		}
	}
	primary, err := invokeEntries(store, "Entries", branchTip)
	if err != nil {
		return nil, nil, nil, err
	}
	all, _ := invokeEntries(store, "AllEntries", nil)
	annotations, annotationErr := invokeEntries(store, "Annotations", nil)
	if annotationErr != nil {
		// Older adapters expose only AllEntries. Filter detached records from
		// that snapshot as a safe compatibility fallback; never make a missing
		// optional method fail history projection.
		annotations = detachedAnnotations(all)
	} else if len(annotations) == 0 {
		// A few transitional stores return an empty Annotations method while
		// still carrying records in AllEntries. Fill only when the explicit
		// method yielded no records.
		annotations = detachedAnnotations(all)
	}
	return primary, all, annotations, nil
}

// activeBranchTipProvider safely probes the optional snapshot adapter.  A
// typed nil pointer can still satisfy the interface; avoid invoking its value
// receiver so malformed callers receive the normal history-store error below
// instead of a reflection panic.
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
		// Presence of the adapter means the snapshot is authoritative.  Treat
		// a nil result as an empty active branch rather than silently exposing
		// the whole flat log.
		empty := ""
		return &empty, true
	}
	return tip, true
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
		// Accept a plain struct with an Entries field (sessions.History).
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
			// A plain History-like struct commonly has Entries plus detached
			// Annotations but no AllEntries field. For AllEntries, the node
			// entries are still a useful compatibility snapshot; for
			// Annotations an absent field must remain an optional method.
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
		if kind == "turn_timing" || kind == "post_chat_followup" {
			result = append(result, cloneMapDeep(entry))
		}
	}
	return result
}

// applyBranchTip is used only for legacy struct/slice stores that expose all
// nodes as a field. Method-based stores remain authoritative for branch
// selection. A missing tip returns an unchanged ordered snapshot.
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

func mergeChildContinuations(primary, all []map[string]any) []map[string]any {
	if len(primary) == 0 || len(all) == 0 {
		return primary
	}
	childLoops := make(map[string]struct{})
	primaryIDs := make(map[string]struct{})
	for _, entry := range primary {
		id := asString(entry["id"])
		if id != "" {
			primaryIDs[id] = struct{}{}
		}
		loop := stringOrDefault(entry["loop_name"], "root")
		if loop != "root" {
			childLoops[loop] = struct{}{}
		}
	}
	if len(childLoops) == 0 {
		return primary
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
		_, child := childLoops[loop]
		_, parentIncluded := included[parent]
		if !isPrimary && !(child && parentIncluded) {
			continue
		}
		merged = append(merged, entry)
		if id != "" {
			included[id] = struct{}{}
		}
	}
	return merged
}

func visibleHistoryEntries(store any, branchTip *string) ([]map[string]any, error) {
	primary, all, _, err := historyEntries(store, branchTip)
	if err != nil {
		return nil, err
	}
	return mergeChildContinuations(primary, all), nil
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
	// A time.Time carrying the process-local location is the usual result of a
	// naive runtime datetime. Any non-local location (including explicit UTC)
	// remains aware. When parsing makes naive and UTC indistinguishable, the
	// transport can override this inference with Event.TimestampHasZone.
	return value.Location() != time.Local
}

func eventHasExplicitZone(event Event) bool {
	if event.TimestampHasZone != nil {
		return *event.TimestampHasZone
	}
	return hasExplicitZone(event.Timestamp)
}
