package projections

// This file contains the pure, allocation-bounded pieces shared by the live
// event reducer and the history adapter.  It deliberately has no filesystem,
// network, or process dependencies; callers own persistence and transport.

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"reflect"
	"strconv"
	"strings"
	"time"
)

// ProjectionFromAssistantMessageOptions describes the persisted assistant
// message shape.  Message is intentionally an open map: history entries may
// gain fields before the Go reader does.
type ProjectionFromAssistantMessageOptions struct {
	EntryID      string
	LoopID       string
	Message      map[string]any
	Sequence     int
	StartedAt    *string
	DisplayName  func(string) string
	AsOptional   func(any) *string
	BlockBuilder func(map[string]any, func(string) string) []ContentBlock
	// Legacy callback names from the first Go rewrite.  They are aliases for
	// AsOptional/BlockBuilder and are intentionally accepted during the
	// transition so history adapters can be upgraded independently.
	AsOptionalString         func(any) *string
	BlocksFromHistoryMessage func(map[string]any) []ContentBlock
}

// BuildContextTurn projects one persisted Context contribution.  Context
// entries are deliberately represented as completed system turns rather than
// folded into the surrounding assistant message: the UI needs to show which
// contribution was published/retained/removed and the exact display payload
// that was used for that prompt.
//
// The validation mirrors host/projections/_context.py.  In particular, a
// malformed source/data object is ignored instead of producing a partial
// projection, and bool is not accepted as a context order.
func BuildContextTurn(entry map[string]any, sequence int, fallbackTurnID func() string) *TurnProjection {
	if entry == nil || stringOrDefault(entry["kind"], "") != "context" {
		return nil
	}
	source := mapValue(entry["source"])
	data := mapValue(entry["data"])
	if source == nil || data == nil {
		return nil
	}
	contextKind, okKind := nonEmptyContextString(source["kind"])
	contextKey, okKey := nonEmptyContextString(source["key"])
	contextName, okName := nonEmptyContextString(data["contribution_name"])
	contextRevision, okRevision := nonEmptyContextString(data["revision"])
	if !okKind || !okKey || !okName || !okRevision {
		return nil
	}
	contextOrder, okOrder := strictIntegerValue(data["order"])
	if !okOrder {
		return nil
	}
	contextAction, okAction := nonEmptyContextString(data["action"])
	if !okAction {
		return nil
	}
	action := ContextAction(contextAction)
	if err := ValidateContextAction(action); err != nil {
		return nil
	}
	entryID, _ := nonEmptyContextString(entry["id"])
	if entryID == "" && fallbackTurnID != nil {
		entryID = fallbackTurnID()
	}
	if entryID == "" {
		return nil
	}
	loopID := stringOrDefault(entry["loop_name"], "root")
	display := mapValue(data["display"])
	if display == nil {
		display = map[string]any{}
	}
	sources := anySlice(display["sources"])
	if sources == nil {
		sources = []any{}
	} else {
		// The Python projection copies the list so a caller cannot mutate the
		// persisted entry through the returned turn.
		sources = append([]any(nil), sources...)
	}
	var contextContent any
	if message := mapValue(entry["message"]); message != nil {
		contextContent = message["content"]
	}
	var displayTitle, displaySummary *string
	if value, ok := display["title"].(string); ok {
		displayTitle = stringPtr(value)
	}
	if value, ok := display["summary"].(string); ok {
		displaySummary = stringPtr(value)
	}
	durationMS := 0 // Context cards match the Python live/history protocol.
	turn := &TurnProjection{
		ID: entryID, Sequence: sequence, TurnID: entryID, LoopID: loopID,
		Kind: KindContext, Role: RoleSystem, Status: StatusCompleted,
		Blocks: []ContentBlock{}, ToolCalls: []ToolCallProjection{},
		DurationMS: &durationMS, ContextKind: stringPtr(contextKind),
		ContextKey: stringPtr(contextKey), ContextName: stringPtr(contextName),
		ContextOrder: &contextOrder, ContextAction: &action,
		ContextRevision: stringPtr(contextRevision), ContextContent: contextContent,
		DisplayTitle: displayTitle, DisplaySummary: displaySummary, Sources: sources,
	}
	return turn
}

// NormalizePostChatFollowup applies the same small, defensive normalization as
// the Python history dispatcher. It keeps the persisted annotation open-ended
// while preventing duplicate/unsafe artifact rows from reaching clients.
func NormalizePostChatFollowup(data map[string]any, assistantEntryID string) *PostChatFollowup {
	if data == nil {
		return nil
	}
	suggestions := make([]string, 0, 3)
	seenSuggestions := make(map[string]struct{})
	for _, raw := range anySlice(data["suggestions"]) {
		text, ok := raw.(string)
		if !ok {
			continue
		}
		text = strings.TrimSpace(text)
		if text == "" {
			continue
		}
		if _, exists := seenSuggestions[text]; exists {
			continue
		}
		seenSuggestions[text] = struct{}{}
		suggestions = append(suggestions, text)
		if len(suggestions) == 3 {
			break
		}
	}
	artifacts := make([]FinalArtifact, 0, 20)
	seenTargets := make(map[string]struct{})
	for _, raw := range anySlice(data["final_artifacts"]) {
		item := mapValue(raw)
		if item == nil {
			continue
		}
		target := strings.TrimSpace(asString(item["target"]))
		if target == "" {
			continue
		}
		if _, exists := seenTargets[target]; exists {
			continue
		}
		lower := strings.ToLower(target)
		isLink := strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://")
		if !isLink {
			parts := strings.Split(target, "/")
			unsafe := false
			for _, part := range parts {
				if part == ".." {
					unsafe = true
					break
				}
			}
			if unsafe {
				continue
			}
		}
		seenTargets[target] = struct{}{}
		kind := "file"
		if isLink {
			kind = "link"
		}
		artifacts = append(artifacts, FinalArtifact{Kind: kind, Target: target, Label: strings.TrimSpace(asString(item["label"]))})
		if len(artifacts) == 20 {
			break
		}
	}
	recaption := asString(data["recaption"])
	feedbackEligible := data["feedback_eligible"] == true
	if len(suggestions) == 0 && recaption == "" && len(artifacts) == 0 && !feedbackEligible {
		return nil
	}
	return &PostChatFollowup{
		AssistantEntryID: assistantEntryID,
		Recaption:        recaption,
		Suggestions:      suggestions,
		FinalArtifacts:   artifacts,
		FeedbackEligible: feedbackEligible,
		FeedbackScope:    "latest_result",
	}
}

// ContextTurn is a compatibility spelling for adapters that prefer a noun.
func ContextTurn(entry map[string]any, sequence int, fallbackTurnID func() string) *TurnProjection {
	return BuildContextTurn(entry, sequence, fallbackTurnID)
}

// ProjectionFromAssistantMessage converts one persisted assistant message to
// a completed turn.  It is exported for the history handler and golden tests;
// live events use the same field helpers through ProjectionBuilder.
func ProjectionFromAssistantMessage(options ProjectionFromAssistantMessageOptions) TurnProjection {
	displayName := options.DisplayName
	if displayName == nil {
		displayName = func(name string) string { return name }
	}
	asOptional := options.AsOptional
	if asOptional == nil {
		asOptional = options.AsOptionalString
	}
	if asOptional == nil {
		asOptional = optionalStringValue
	}
	message := options.Message
	if message == nil {
		message = map[string]any{}
	}

	blocksBuilder := options.BlocksFromHistoryMessage
	if blocksBuilder == nil && options.BlockBuilder != nil {
		blocksBuilder = func(m map[string]any) []ContentBlock {
			return options.BlockBuilder(m, displayName)
		}
	}
	blocks := BlocksFromHistoryMessage(message, displayName)
	if blocksBuilder != nil {
		blocks = blocksBuilder(message)
	}
	toolCalls := make([]ToolCallProjection, 0)
	if !truthyValue(message["_error"]) {
		displayNames := persistedToolDisplayNamesForMessage(message)
		for _, raw := range mapSlice(message["tool_calls"]) {
			function := mapValue(raw["function"])
			name := asString(function["name"])
			display := displayNames.forCall(raw, name, displayName)
			toolCalls = append(toolCalls, ToolCallProjection{
				ID:            asString(raw["id"]),
				ToolName:      name,
				DisplayName:   display,
				Arguments:     asString(function["arguments"]),
				Status:        ToolPending,
				Result:        nil,
				DurationMS:    nil,
				StartedAt:     nil,
				RanInParallel: false,
				SubagentRuns:  []RunTiming{},
			})
		}
	}
	if truthyValue(message["_error"]) {
		// A failed LLM response may contain a half-written canonical tool call;
		// the stream path drops that call as well.
		filtered := blocks[:0]
		for _, block := range blocks {
			if block.Type != ContentToolUse {
				filtered = append(filtered, block)
			}
		}
		blocks = filtered
	}
	status := StatusCompleted
	if truthyValue(message["_interrupted"]) {
		status = StatusInterrupted
	} else if truthyValue(message["_error"]) {
		status = StatusFailed
	}
	var errorMessage *string
	if status == StatusFailed {
		errorMessage = asOptional(message["_error_message"])
	}
	model := asOptional(message["_model"])
	if model == nil {
		model = asOptional(message["model"])
	}
	var usage map[string]any
	if rawUsage := mapValue(message["_usage"]); rawUsage != nil {
		usage = cloneMapDeep(rawUsage)
	}
	// Real timing wins: a persisted `_started_at` is the provider-request
	// start.  options.StartedAt is only the legacy session fallback (the entry
	// persistence time) and must not impersonate the real start (#2581 A1).
	startedAt := options.StartedAt
	reportedTiming := false
	if value, ok := message["_started_at"].(string); ok && value != "" {
		startedAt = &value
		reportedTiming = true
	}
	turn := TurnProjection{
		ID:                   options.EntryID,
		Sequence:             options.Sequence,
		TurnID:               options.EntryID,
		LoopID:               options.LoopID,
		Kind:                 KindMessage,
		Role:                 RoleAssistant,
		Status:               status,
		ErrorMessage:         errorMessage,
		Blocks:               blocks,
		ToolCalls:            toolCalls,
		Model:                model,
		Usage:                usage,
		DurationMS:           roundedNonNegativeIntPtr(message["_duration_ms"]),
		FirstTokenMS:         roundedNonNegativeIntPtr(message["_first_token_ms"]),
		StreamDurationMS:     roundedNonNegativeIntPtr(message["_stream_duration_ms"]),
		ParentForkToolCallID: asOptional(message["_parent_fork_tool_call_id"]),
		StartedAt:            startedAt,
		HasReportedTiming:    reportedTiming,
	}
	return turn
}

// BlocksFromHistoryMessage preserves the persisted block order when _blocks
// is available, and otherwise follows Python's reasoning → text → tool order.
func BlocksFromHistoryMessage(message map[string]any, displayName func(string) string) []ContentBlock {
	if displayName == nil {
		displayName = func(name string) string { return name }
	}
	if rawBlocks := anySlice(message["_blocks"]); rawBlocks != nil {
		blocks := make([]ContentBlock, 0, len(rawBlocks))
		displayNames := persistedToolDisplayNamesForMessage(message)
		for _, raw := range rawBlocks {
			item := mapValue(raw)
			switch asString(item["type"]) {
			case "thinking":
				blocks = append(blocks, ContentBlock{Type: ContentThinking, Content: valueOr(item["thinking"], "")})
			case "text":
				blocks = append(blocks, ContentBlock{Type: ContentText, Content: valueOr(item["text"], "")})
			case "tool_call":
				name := asString(item["name"])
				id := asString(item["id"])
				display := displayNames.forBlock(item, name, displayName)
				blocks = append(blocks, newToolBlock(ContentToolUse, valueOr(item["arguments"], ""), id, name, display))
			}
		}
		return blocks
	}
	blocks := make([]ContentBlock, 0, 1+len(anySlice(message["tool_calls"])))
	if truthyValue(message["_reasoning"]) {
		blocks = append(blocks, ContentBlock{Type: ContentThinking, Content: message["_reasoning"]})
	}
	if includeHistoryContent(message["content"]) {
		blocks = append(blocks, ContentBlock{Type: ContentText, Content: message["content"]})
	}
	displayNames := persistedToolDisplayNamesForMessage(message)
	for _, raw := range mapSlice(message["tool_calls"]) {
		function := mapValue(raw["function"])
		name := asString(function["name"])
		display := displayNames.forCall(raw, name, displayName)
		blocks = append(blocks, newToolBlock(ContentToolUse, asString(function["arguments"]), asString(raw["id"]), name, display))
	}
	return blocks
}

// persistedToolDisplayNames keeps labels local to one assistant message. A
// runtime tool can be re-registered with another label later in the session;
// indexing by name across the whole history would then rewrite earlier calls.
// IDs are authoritative. Name fallbacks are used only when that name has one
// unambiguous label in this message, otherwise the stable resolver wins.
type persistedToolDisplayNames struct {
	callByID       map[string]string
	blockByID      map[string]string
	callByName     map[string]string
	blockByName    map[string]string
	ambiguousCalls map[string]bool
	ambiguousBlock map[string]bool
}

func persistedToolDisplayNamesForMessage(message map[string]any) persistedToolDisplayNames {
	labels := persistedToolDisplayNames{
		callByID:       make(map[string]string),
		blockByID:      make(map[string]string),
		callByName:     make(map[string]string),
		blockByName:    make(map[string]string),
		ambiguousCalls: make(map[string]bool),
		ambiguousBlock: make(map[string]bool),
	}
	for _, call := range mapSlice(message["tool_calls"]) {
		name := asString(mapValue(call["function"])["name"])
		label := asString(call["display_name"])
		if label == "" {
			continue
		}
		if id := asString(call["id"]); id != "" {
			labels.callByID[id] = label
		}
		addUniqueToolDisplayName(labels.callByName, labels.ambiguousCalls, name, label)
	}
	for _, block := range mapSlice(message["_blocks"]) {
		if asString(block["type"]) != "tool_call" {
			continue
		}
		name := asString(block["name"])
		label := asString(block["display_name"])
		if label == "" {
			continue
		}
		if id := asString(block["id"]); id != "" {
			labels.blockByID[id] = label
		}
		addUniqueToolDisplayName(labels.blockByName, labels.ambiguousBlock, name, label)
	}
	return labels
}

func addUniqueToolDisplayName(labels map[string]string, ambiguous map[string]bool, name, label string) {
	if name == "" || ambiguous[name] {
		return
	}
	if previous, exists := labels[name]; exists && previous != label {
		delete(labels, name)
		ambiguous[name] = true
		return
	}
	labels[name] = label
}

func (labels persistedToolDisplayNames) forCall(call map[string]any, name string, base func(string) string) string {
	if label := asString(call["display_name"]); label != "" {
		return label
	}
	if id := asString(call["id"]); id != "" {
		if label := labels.callByID[id]; label != "" {
			return label
		}
		if label := labels.blockByID[id]; label != "" {
			return label
		}
	}
	if !labels.ambiguousCalls[name] {
		if label := labels.callByName[name]; label != "" {
			return label
		}
	}
	if !labels.ambiguousBlock[name] {
		if label := labels.blockByName[name]; label != "" {
			return label
		}
	}
	return resolveHistoryDisplayName(base, name)
}

func (labels persistedToolDisplayNames) forBlock(block map[string]any, name string, base func(string) string) string {
	if label := asString(block["display_name"]); label != "" {
		return label
	}
	if id := asString(block["id"]); id != "" {
		if label := labels.blockByID[id]; label != "" {
			return label
		}
		if label := labels.callByID[id]; label != "" {
			return label
		}
	}
	if !labels.ambiguousBlock[name] {
		if label := labels.blockByName[name]; label != "" {
			return label
		}
	}
	if !labels.ambiguousCalls[name] {
		if label := labels.callByName[name]; label != "" {
			return label
		}
	}
	return resolveHistoryDisplayName(base, name)
}

func resolveHistoryDisplayName(base func(string) string, name string) string {
	if base == nil {
		return name
	}
	return base(name)
}

// AttachToolResultToProjection updates the matching call and upserts one
// result block.  Repeated done/delta events replace the existing block rather
// than producing duplicate UI rows.
func AttachToolResultToProjection(projection *TurnProjection, toolCallID string, result any, durationMS *int, ranInParallel *bool, isError bool, startedAt *string) {
	AttachToolResultToProjectionWithSource(projection, toolCallID, result, durationMS, ranInParallel, isError, nil, startedAt)
}

// AttachToolResultToProjectionWithSource is the history-aware form of
// AttachToolResultToProjection. Child AskUserQuestion results carry a
// source_loop object in Python; keeping the optional source here lets the
// history reducer use the same enrichment as the live path without changing
// the long-standing helper signature used by other slices.
func AttachToolResultToProjectionWithSource(projection *TurnProjection, toolCallID string, result any, durationMS *int, ranInParallel *bool, isError bool, sourceLoop map[string]string, startedAt *string) {
	if projection == nil {
		return
	}
	status := ToolStatusFromResult(result)
	if isError {
		status = ToolError
	}
	toolName, displayName := "", ""
	enrichedResult := result
	for i := range projection.ToolCalls {
		call := &projection.ToolCalls[i]
		if call.ID != toolCallID {
			continue
		}
		call.Status = status
		if text, ok := result.(string); ok {
			enrichedResult = MaybeEnrichAskUserResult(call.ToolName, text, sourceLoop)
		}
		call.Result = enrichedResult
		if durationMS != nil {
			v := *durationMS
			call.DurationMS = &v
		}
		if ranInParallel != nil {
			call.RanInParallel = *ranInParallel
		}
		if startedAt != nil {
			v := *startedAt
			call.StartedAt = &v
		}
		toolName, displayName = call.ToolName, call.DisplayName
		break
	}
	upsertToolResultBlock(&projection.Blocks, toolCallID, enrichedResult, toolName, displayName)
}

// ApplyToolResult is the state equivalent of AttachToolResultToProjection.
func ApplyToolResult(state *TurnState, toolCallID string, result any, status ToolCallStatus, durationMS *int, ranInParallel *bool, startedAt *string) {
	if state == nil {
		return
	}
	toolName, displayName := "", ""
	for i := range state.ToolCalls {
		call := &state.ToolCalls[i]
		if call.ID != toolCallID {
			continue
		}
		call.Status = status
		call.Result = result
		if durationMS != nil {
			v := *durationMS
			call.DurationMS = &v
		}
		if ranInParallel != nil {
			call.RanInParallel = *ranInParallel
		}
		if startedAt != nil {
			v := *startedAt
			call.StartedAt = &v
		}
		toolName, displayName = call.ToolName, call.DisplayName
		break
	}
	upsertToolResultBlock(&state.Blocks, toolCallID, result, toolName, displayName)
}

// AppendToolResultDelta appends a streamed result fragment to both the call
// and its visible block.  A missing call is tolerated; the block still gives
// the UI a faithful result row.
func AppendToolResultDelta(state *TurnState, toolCallID, delta string) {
	if state == nil || toolCallID == "" || delta == "" {
		return
	}
	current := ""
	toolName, displayName := "", ""
	for i := range state.ToolCalls {
		call := &state.ToolCalls[i]
		if call.ID != toolCallID {
			continue
		}
		if text, ok := call.Result.(string); ok {
			current = text
		}
		toolName, displayName = call.ToolName, call.DisplayName
		call.Result = current + delta
		break
	}
	for _, block := range state.Blocks {
		if block.Type == ContentToolResult && block.ToolCallID != nil && *block.ToolCallID == toolCallID {
			if text, ok := block.Content.(string); ok {
				current = text
			}
			break
		}
	}
	upsertToolResultBlock(&state.Blocks, toolCallID, current+delta, toolName, displayName)
}

func upsertToolResultBlock(blocks *[]ContentBlock, toolCallID string, result any, toolName, displayName string) {
	if blocks == nil {
		return
	}
	for i := range *blocks {
		block := &(*blocks)[i]
		if block.Type != ContentToolResult || block.ToolCallID == nil || *block.ToolCallID != toolCallID {
			continue
		}
		block.Content = result
		if toolName != "" {
			block.ToolName = stringPtr(toolName)
		}
		if displayName != "" {
			block.DisplayName = stringPtr(displayName)
		}
		return
	}
	*blocks = append(*blocks, newToolBlock(ContentToolResult, result, toolCallID, toolName, displayName))
}

func newToolBlock(blockType ContentBlockType, content any, toolCallID, toolName, displayName string) ContentBlock {
	block := ContentBlock{Type: blockType, Content: content}
	if toolCallID != "" {
		block.ToolCallID = stringPtr(toolCallID)
	}
	if toolName != "" {
		block.ToolName = stringPtr(toolName)
	}
	if displayName != "" {
		block.DisplayName = stringPtr(displayName)
	}
	return block
}

func appendTextBlock(state *TurnState, blockType ContentBlockType, content any) {
	if state == nil || content == nil || content == "" {
		return
	}
	text := asString(content)
	if text == "" {
		return
	}
	if n := len(state.Blocks); n > 0 && state.Blocks[n-1].Type == blockType {
		if previous, ok := state.Blocks[n-1].Content.(string); ok {
			state.Blocks[n-1].Content = previous + text
			return
		}
	}
	state.Blocks = append(state.Blocks, ContentBlock{Type: blockType, Content: text})
}

func appendToolCallArguments(state *TurnState, toolCallID, delta string) {
	if state == nil || toolCallID == "" || delta == "" {
		return
	}
	for i := range state.ToolCalls {
		if state.ToolCalls[i].ID != toolCallID {
			continue
		}
		state.ToolCalls[i].Arguments += delta
		for j := range state.Blocks {
			if state.Blocks[j].Type == ContentToolUse && state.Blocks[j].ToolCallID != nil && *state.Blocks[j].ToolCallID == toolCallID {
				state.Blocks[j].Content = state.ToolCalls[i].Arguments
			}
		}
		return
	}
}

func upsertToolCall(state *TurnState, toolCallID, toolName, arguments string, displayName func(string) string, nextID func() string) {
	if state == nil {
		return
	}
	if toolCallID == "" && nextID != nil {
		toolCallID = nextID()
	}
	if displayName == nil {
		displayName = func(name string) string { return name }
	}
	shown := displayName(toolName)
	for i := range state.ToolCalls {
		call := &state.ToolCalls[i]
		if call.ID != toolCallID {
			continue
		}
		if toolName != "" {
			call.ToolName = toolName
			call.DisplayName = shown
		}
		if arguments != "" {
			call.Arguments = arguments
		}
		upsertToolUseBlock(state, toolCallID, toolName, shown, call.Arguments)
		return
	}
	state.ToolCalls = append(state.ToolCalls, ToolCallProjection{ID: toolCallID, ToolName: toolName, DisplayName: shown, Arguments: arguments, Status: ToolPending, SubagentRuns: []RunTiming{}})
	upsertToolUseBlock(state, toolCallID, toolName, shown, arguments)
}

func upsertToolUseBlock(state *TurnState, toolCallID, toolName, displayName, arguments string) {
	for i := range state.Blocks {
		block := &state.Blocks[i]
		if block.Type != ContentToolUse || block.ToolCallID == nil || *block.ToolCallID != toolCallID {
			continue
		}
		if arguments != "" {
			block.Content = arguments
		}
		if toolName != "" {
			block.ToolName = stringPtr(toolName)
		}
		if displayName != "" {
			block.DisplayName = stringPtr(displayName)
		}
		return
	}
	state.Blocks = append(state.Blocks, newToolBlock(ContentToolUse, arguments, toolCallID, toolName, displayName))
}

func replaceTextContent(state *TurnState, content string) {
	if state == nil {
		return
	}
	current := ""
	for _, block := range state.Blocks {
		if block.Type == ContentText {
			current += asString(block.Content)
		}
	}
	if current == content {
		return
	}
	blocks := make([]ContentBlock, 0, len(state.Blocks)+1)
	inserted := false
	for _, block := range state.Blocks {
		if block.Type == ContentText {
			if content != "" && !inserted {
				blocks = append(blocks, ContentBlock{Type: ContentText, Content: content})
				inserted = true
			}
			continue
		}
		blocks = append(blocks, block)
	}
	if content != "" && !inserted {
		index := len(blocks)
		for i, block := range blocks {
			if block.Type == ContentToolUse {
				index = i
				break
			}
		}
		blocks = append(blocks, ContentBlock{})
		copy(blocks[index+1:], blocks[index:])
		blocks[index] = ContentBlock{Type: ContentText, Content: content}
	}
	state.Blocks = blocks
}

func applyResponseBlockOrder(state *TurnState, value any) bool {
	raw := anySlice(value)
	if raw == nil {
		return false
	}
	ordered := make([]ContentBlock, 0, len(raw))
	for _, item := range raw {
		block := mapValue(item)
		switch asString(block["type"]) {
		case "text":
			if content := asString(block["text"]); content != "" {
				ordered = append(ordered, ContentBlock{Type: ContentText, Content: content})
			}
		case "thinking":
			if content := asString(block["thinking"]); content != "" {
				ordered = append(ordered, ContentBlock{Type: ContentThinking, Content: content})
			}
		case "tool_call":
			id := asString(block["id"])
			for _, candidate := range state.Blocks {
				if candidate.Type == ContentToolUse && candidate.ToolCallID != nil && *candidate.ToolCallID == id {
					ordered = append(ordered, candidate)
					break
				}
			}
		}
	}
	if len(ordered) == 0 && len(raw) > 0 {
		return false
	}
	for _, block := range state.Blocks {
		if block.Type != ContentText && block.Type != ContentThinking && block.Type != ContentToolUse {
			ordered = append(ordered, block)
		}
	}
	state.Blocks = ordered
	return true
}

func historyMarker(turnID string, sequence int, loopID string, blockType ContentBlockType, content any, toolCallID *string) TurnProjection {
	block := ContentBlock{Type: blockType, Content: content}
	if toolCallID != nil {
		v := *toolCallID
		block.ToolCallID = &v
	}
	return TurnProjection{ID: turnID, Sequence: sequence, TurnID: turnID, LoopID: loopID, Kind: KindMessage, Role: RoleAssistant, Status: StatusCompleted, Blocks: []ContentBlock{block}, ToolCalls: []ToolCallProjection{}, DurationMS: nil}
}

// HistoryMarker and EmitMarker are small compatibility helpers used by the
// forthcoming special-event slices.
func HistoryMarker(turnID string, sequence int, loopID string, blockType ContentBlockType, content any, toolCallID *string) TurnProjection {
	return historyMarker(turnID, sequence, loopID, blockType, content, toolCallID)
}

func EmitMarker(turnID string, sequence int, loopID string, blockType ContentBlockType, content any) TurnProjection {
	return historyMarker(turnID, sequence, loopID, blockType, content, nil)
}

func SyncPatch(state *TurnState, sequence int) (PatchEnvelope, error) {
	if state == nil {
		return PatchEnvelope{}, ErrInvalidState
	}
	turn, err := state.Snapshot(sequence, StatusStreaming, time.Time{})
	if err != nil {
		return PatchEnvelope{}, err
	}
	return PatchEnvelope{Sequence: sequence, TurnID: state.TurnID, LoopID: state.LoopID, PatchType: "sync", Data: map[string]any{"turn": turn}}, nil
}

func FinalizeTurn(state *TurnState, sequence int, status TurnStatus, finishedAt time.Time) (*TurnProjection, error) {
	if state == nil {
		return nil, nil
	}
	turn, err := state.Finalize(sequence, status, finishedAt)
	if err != nil {
		return nil, err
	}
	return &turn, nil
}

// SourceLoopFor and MaybeEnrichAskUserResult remain pure extension points for
// the child-pause slice.  They are harmless for ordinary root tool calls.
func SourceLoopFor(loopID string, descriptions map[string]string) map[string]string {
	if loopID == "root" || descriptions == nil || descriptions[loopID] == "" {
		return nil
	}
	return map[string]string{"loop_name": loopID, "description": descriptions[loopID]}
}

func MaybeEnrichAskUserResult(toolName, result string, sourceLoop map[string]string) string {
	if sourceLoop == nil || sourceLoop["loop_name"] == "" || sourceLoop["description"] == "" || lastComponent(toolName, ":") != "AskUserQuestion" {
		return result
	}
	payload, err := decodeOrderedJSON([]byte(result))
	if err != nil || payload.kind != orderedJSONObject {
		return result
	}
	payload.setObjectField("source_loop", orderedJSONValue{
		kind: orderedJSONObject,
		object: []orderedJSONField{
			{key: "loop_name", value: orderedJSONString(sourceLoop["loop_name"])},
			{key: "description", value: orderedJSONString(sourceLoop["description"])},
		},
	})
	encoded, err := payload.encode()
	if err != nil {
		return result
	}
	return encoded
}

// orderedJSONValue is a small JSON DOM used only for synthetic tool-result
// strings.  Python's json.loads/json.dumps preserve object insertion order,
// emit spaces after separators, and do not HTML-escape Unicode strings.  A Go
// map cannot retain those semantics, so this decoder keeps the order (and
// duplicate-key replacement position) explicitly.
type orderedJSONKind byte

const (
	orderedNull orderedJSONKind = iota
	orderedBool
	orderedNumber
	orderedString
	orderedArray
	orderedJSONObject
)

type orderedJSONField struct {
	key   string
	value orderedJSONValue
}

type orderedJSONValue struct {
	kind   orderedJSONKind
	scalar any
	array  []orderedJSONValue
	object []orderedJSONField
}

func orderedJSONString(value string) orderedJSONValue {
	return orderedJSONValue{kind: orderedString, scalar: value}
}

func decodeOrderedJSON(data []byte) (orderedJSONValue, error) {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	value, err := decodeProjectionOrderedJSONValue(decoder)
	if err != nil {
		return orderedJSONValue{}, err
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		if err == nil {
			return orderedJSONValue{}, fmt.Errorf("trailing JSON value")
		}
		return orderedJSONValue{}, err
	}
	return value, nil
}

func decodeProjectionOrderedJSONValue(decoder *json.Decoder) (orderedJSONValue, error) {
	token, err := decoder.Token()
	if err != nil {
		return orderedJSONValue{}, err
	}
	if delimiter, ok := token.(json.Delim); ok {
		switch delimiter {
		case '{':
			value := orderedJSONValue{kind: orderedJSONObject, object: make([]orderedJSONField, 0)}
			for decoder.More() {
				keyToken, err := decoder.Token()
				if err != nil {
					return orderedJSONValue{}, err
				}
				key, ok := keyToken.(string)
				if !ok {
					return orderedJSONValue{}, fmt.Errorf("JSON object key is not a string")
				}
				fieldValue, err := decodeProjectionOrderedJSONValue(decoder)
				if err != nil {
					return orderedJSONValue{}, err
				}
				value.setObjectField(key, fieldValue)
			}
			if closing, err := decoder.Token(); err != nil || closing != json.Delim('}') {
				if err != nil {
					return orderedJSONValue{}, err
				}
				return orderedJSONValue{}, fmt.Errorf("unterminated JSON object")
			}
			return value, nil
		case '[':
			value := orderedJSONValue{kind: orderedArray, array: make([]orderedJSONValue, 0)}
			for decoder.More() {
				item, err := decodeProjectionOrderedJSONValue(decoder)
				if err != nil {
					return orderedJSONValue{}, err
				}
				value.array = append(value.array, item)
			}
			if closing, err := decoder.Token(); err != nil || closing != json.Delim(']') {
				if err != nil {
					return orderedJSONValue{}, err
				}
				return orderedJSONValue{}, fmt.Errorf("unterminated JSON array")
			}
			return value, nil
		default:
			return orderedJSONValue{}, fmt.Errorf("unexpected JSON delimiter %q", delimiter)
		}
	}
	switch scalar := token.(type) {
	case nil:
		return orderedJSONValue{kind: orderedNull}, nil
	case bool:
		return orderedJSONValue{kind: orderedBool, scalar: scalar}, nil
	case json.Number:
		return orderedJSONValue{kind: orderedNumber, scalar: scalar}, nil
	case string:
		return orderedJSONString(scalar), nil
	default:
		return orderedJSONValue{}, fmt.Errorf("unsupported JSON token %T", token)
	}
}

func (value *orderedJSONValue) setObjectField(key string, fieldValue orderedJSONValue) {
	for index := range value.object {
		if value.object[index].key == key {
			// Match Python dict assignment: replacing a duplicate key keeps its
			// original insertion position.
			value.object[index].value = fieldValue
			return
		}
	}
	value.object = append(value.object, orderedJSONField{key: key, value: fieldValue})
}

func (value orderedJSONValue) encode() (string, error) {
	var out strings.Builder
	if err := value.encodeTo(&out); err != nil {
		return "", err
	}
	return out.String(), nil
}

func (value orderedJSONValue) encodeTo(out *strings.Builder) error {
	switch value.kind {
	case orderedNull:
		out.WriteString("null")
	case orderedBool:
		if value.scalar.(bool) {
			out.WriteString("true")
		} else {
			out.WriteString("false")
		}
	case orderedNumber:
		number, ok := value.scalar.(json.Number)
		if !ok {
			return fmt.Errorf("ordered JSON number has type %T", value.scalar)
		}
		out.WriteString(pythonJSONNumber(number.String()))
	case orderedString:
		encoded, err := pauseJSONString(value.scalar.(string))
		if err != nil {
			return err
		}
		out.WriteString(encoded)
	case orderedArray:
		out.WriteByte('[')
		for index, item := range value.array {
			if index > 0 {
				out.WriteString(", ")
			}
			if err := item.encodeTo(out); err != nil {
				return err
			}
		}
		out.WriteByte(']')
	case orderedJSONObject:
		out.WriteByte('{')
		for index, field := range value.object {
			if index > 0 {
				out.WriteString(", ")
			}
			key, err := pauseJSONString(field.key)
			if err != nil {
				return err
			}
			out.WriteString(key)
			out.WriteString(": ")
			if err := field.value.encodeTo(out); err != nil {
				return err
			}
		}
		out.WriteByte('}')
	default:
		return fmt.Errorf("unknown ordered JSON kind %d", value.kind)
	}
	return nil
}

func pythonJSONNumber(token string) string {
	if !strings.ContainsAny(token, ".eE") {
		if token == "-0" {
			return "0"
		}
		return token
	}
	parsed, err := strconv.ParseFloat(token, 64)
	// ParseFloat reports ErrRange for valid exponents outside float64. Python's
	// json.loads accepts those values and json.dumps renders them as Infinity
	// (or the rounded finite underflow), so preserve the parsed result for that
	// specific error instead of falling back to the original token.
	if err != nil && !errors.Is(err, strconv.ErrRange) {
		return token
	}
	if math.IsNaN(parsed) {
		return "NaN"
	}
	if math.IsInf(parsed, 1) {
		return "Infinity"
	}
	if math.IsInf(parsed, -1) {
		return "-Infinity"
	}
	return formatPythonFloat(parsed)
}

func AskUserResultFromPausePayload(pauseToolData map[string]any, sourceLoop map[string]string) string {
	arguments := mapValue(pauseToolData["arguments"])
	payload := map[string]any{"questions": valueOr(arguments["questions"], []any{})}
	if sourceLoop != nil {
		payload["source_loop"] = map[string]any{"loop_name": sourceLoop["loop_name"], "description": sourceLoop["description"]}
	}
	return marshalJSONCompact(payload)
}

func optionalStringValue(value any) *string {
	if value == nil {
		return nil
	}
	switch typed := value.(type) {
	case string:
		if typed == "" {
			return nil
		}
		v := typed
		return &v
	default:
		text := asString(value)
		if text == "" {
			return nil
		}
		return &text
	}
}

func nonEmptyContextString(value any) (string, bool) {
	text, ok := value.(string)
	return text, ok && text != ""
}

// strictIntegerValue follows Python's `isinstance(value, int) and not bool`
// check used for Context order. JSON adapters that decode into float64 are
// accepted when the value is mathematically integral; fractional, non-finite,
// and boolean values remain invalid.
func strictIntegerValue(value any) (int, bool) {
	switch typed := value.(type) {
	case int:
		return typed, true
	case int8:
		return int(typed), true
	case int16:
		return int(typed), true
	case int32:
		return int(typed), true
	case int64:
		converted := int(typed)
		return converted, int64(converted) == typed
	case uint:
		converted := int(typed)
		return converted, uint(converted) == typed
	case uint8:
		return int(typed), true
	case uint16:
		return int(typed), true
	case uint32:
		converted := int(typed)
		return converted, uint32(converted) == typed
	case uint64:
		converted := int(typed)
		return converted, uint64(converted) == typed
	case float32:
		if math.IsNaN(float64(typed)) || math.IsInf(float64(typed), 0) || float32(int(typed)) != typed {
			return 0, false
		}
		return int(typed), true
	case float64:
		if math.IsNaN(typed) || math.IsInf(typed, 0) || typed != float64(int(typed)) {
			return 0, false
		}
		return int(typed), true
	case json.Number:
		// ParseInt rejects decimal/exponent spellings, matching a JSON integer
		// decoded by Python's json module rather than a float.
		n, err := strconv.ParseInt(string(typed), 10, 64)
		if err != nil {
			return 0, false
		}
		converted := int(n)
		return converted, int64(converted) == n
	default:
		return 0, false
	}
}

func roundedNonNegativeInt(value any) int {
	p := roundedNonNegativeIntPtr(value)
	if p == nil {
		return 0
	}
	return *p
}

func roundedNonNegativeIntPtr(value any) *int {
	n, ok := numberFloat(value)
	if !ok || n < 0 || math.IsNaN(n) || math.IsInf(n, 0) {
		return nil
	}
	v := int(math.RoundToEven(n))
	return &v
}

func truncatedNonNegativeIntPtr(value any) *int {
	n, ok := numberFloat(value)
	if !ok || n < 0 || math.IsNaN(n) || math.IsInf(n, 0) {
		return nil
	}
	v := int(n)
	return &v
}

func numberFloat(value any) (float64, bool) {
	switch typed := value.(type) {
	case int:
		return float64(typed), true
	case int8:
		return float64(typed), true
	case int16:
		return float64(typed), true
	case int32:
		return float64(typed), true
	case int64:
		return float64(typed), true
	case uint:
		return float64(typed), true
	case uint8:
		return float64(typed), true
	case uint16:
		return float64(typed), true
	case uint32:
		return float64(typed), true
	case uint64:
		return float64(typed), true
	case float32:
		return float64(typed), true
	case float64:
		return typed, true
	case json.Number:
		n, err := typed.Float64()
		return n, err == nil
	case string:
		n, err := strconv.ParseFloat(typed, 64)
		return n, err == nil
	default:
		return 0, false
	}
}

func includeHistoryContent(value any) bool {
	if value == nil {
		return false
	}
	if text, ok := value.(string); ok && text == "" {
		return false
	}
	if items := anySlice(value); items != nil && len(items) == 0 {
		return false
	}
	return true
}

func anySlice(value any) []any {
	if value == nil {
		return nil
	}
	if result, ok := value.([]any); ok {
		return result
	}
	rv := reflect.ValueOf(value)
	if rv.Kind() != reflect.Slice && rv.Kind() != reflect.Array {
		return nil
	}
	result := make([]any, rv.Len())
	for i := range result {
		result[i] = rv.Index(i).Interface()
	}
	return result
}

func mapSlice(value any) []map[string]any {
	items := anySlice(value)
	if items == nil {
		return nil
	}
	result := make([]map[string]any, 0, len(items))
	for _, item := range items {
		if m := mapValue(item); m != nil {
			result = append(result, m)
		}
	}
	return result
}

func mapValue(value any) map[string]any {
	if value == nil {
		return nil
	}
	if result, ok := value.(map[string]any); ok {
		return result
	}
	rv := reflect.ValueOf(value)
	if rv.Kind() != reflect.Map || rv.Type().Key().Kind() != reflect.String {
		return nil
	}
	result := make(map[string]any, rv.Len())
	iter := rv.MapRange()
	for iter.Next() {
		result[iter.Key().String()] = iter.Value().Interface()
	}
	return result
}

func valueOr(value, fallback any) any {
	if value == nil {
		return fallback
	}
	return value
}

func asString(value any) string {
	if value == nil {
		return ""
	}
	if text, ok := value.(string); ok {
		return text
	}
	return fmt.Sprint(value)
}

func truthyValue(value any) bool {
	switch typed := value.(type) {
	case nil:
		return false
	case bool:
		return typed
	case string:
		return typed != ""
	case json.Number:
		n, err := typed.Float64()
		return err == nil && n != 0
	case int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64, float32, float64:
		n, ok := numberFloat(value)
		return ok && n != 0
	case []any:
		return len(typed) > 0
	case map[string]any:
		return len(typed) > 0
	default:
		items := anySlice(value)
		if items != nil {
			return len(items) > 0
		}
		return true
	}
}

func lastComponent(value, separator string) string {
	parts := strings.Split(value, separator)
	return parts[len(parts)-1]
}

func stringPtr(value string) *string { return &value }

func cloneMapDeep(value map[string]any) map[string]any {
	if value == nil {
		return nil
	}
	result := make(map[string]any, len(value))
	for key, item := range value {
		result[key] = cloneAny(item)
	}
	return result
}

func cloneAny(value any) any {
	switch typed := value.(type) {
	case map[string]any:
		return cloneMapDeep(typed)
	case []any:
		result := make([]any, len(typed))
		for i, item := range typed {
			result[i] = cloneAny(item)
		}
		return result
	default:
		return value
	}
}

func marshalJSONCompact(value any) string {
	data, err := json.Marshal(value)
	if err != nil {
		return "null"
	}
	return string(data)
}

// Keep a tiny strict JSON helper for tests and future adapters.  It accepts
// Python's separators while avoiding HTML escaping in tool payloads.
func marshalJSONNoHTML(value any) []byte {
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return []byte("null")
	}
	return bytes.TrimSpace(out.Bytes())
}
