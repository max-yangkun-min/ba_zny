package projections

// Tool metadata blocks are side-channel UI projections. They are attached to
// the owning assistant turn only; a bridge/UI event with no matching tool call
// is ignored for bridges and gets a standalone UI turn for historical UI
// records, matching the Python implementation.

import (
	"crypto/rand"
	"encoding/hex"
)

func extractBridgeEntry(entry map[string]any) (toolCallID, deliveryID string, bridge map[string]any) {
	if entry == nil {
		return "", "", nil
	}
	toolCallID = stringOrEmpty(entry["tool_call_id"])
	deliveryID = stringOrEmpty(entry["delivery_id"])
	if value, ok := entry["bridge"].(map[string]any); ok {
		bridge = cloneMetaObject(value)
	}
	return toolCallID, deliveryID, bridge
}

// AttachToolBridgeBlock appends one bridge block to a live turn.
func AttachToolBridgeBlock(state *TurnState, entry map[string]any) {
	if state == nil {
		return
	}
	toolCallID, deliveryID, bridge := extractBridgeEntry(entry)
	if bridge == nil {
		return
	}
	var toolID, delivery *string
	if toolCallID != "" {
		toolID = &toolCallID
	}
	if deliveryID != "" {
		delivery = &deliveryID
	}
	state.Blocks = append(state.Blocks, ContentBlock{Type: ContentToolBridge, Content: bridge, ToolCallID: toolID, DeliveryID: delivery})
}

// AttachToolBridgeToProjection appends one bridge block to a historical or
// detached projection.
func AttachToolBridgeToProjection(projection *TurnProjection, entry map[string]any) {
	if projection == nil {
		return
	}
	toolCallID, deliveryID, bridge := extractBridgeEntry(entry)
	if bridge == nil {
		return
	}
	var toolID, delivery *string
	if toolCallID != "" {
		toolID = &toolCallID
	}
	if deliveryID != "" {
		delivery = &deliveryID
	}
	projection.Blocks = append(projection.Blocks, ContentBlock{Type: ContentToolBridge, Content: bridge, ToolCallID: toolID, DeliveryID: delivery})
}

// HandleToolBridgeEvent ignores events that cannot be associated with an
// existing tool call. This prevents a stray tool output from appearing in a
// different turn after a reconnect.
func HandleToolBridgeEvent(state *TurnState, payload map[string]any) {
	if state == nil {
		return
	}
	toolCallID, _, bridge := extractBridgeEntry(payload)
	if toolCallID == "" || bridge == nil {
		return
	}
	for _, call := range state.ToolCalls {
		if call.ID == toolCallID {
			AttachToolBridgeBlock(state, payload)
			return
		}
	}
}

// FindHistoryProjectionForToolCall searches newest-first, as Python does, and
// returns a pointer into the supplied slice.
func FindHistoryProjectionForToolCall(projections []TurnProjection, loopID, toolCallID string) *TurnProjection {
	if toolCallID == "" {
		return nil
	}
	for i := len(projections) - 1; i >= 0; i-- {
		projection := &projections[i]
		if projection.Role != RoleAssistant || projection.LoopID != loopID {
			continue
		}
		for _, call := range projection.ToolCalls {
			if call.ID == toolCallID {
				return projection
			}
		}
	}
	return nil
}

// ApplyHistoryToolBridgeEntry attaches a persisted bridge to its owning
// assistant projection. It intentionally never synthesizes an owner.
func ApplyHistoryToolBridgeEntry(projections []TurnProjection, entry map[string]any) {
	if entry == nil {
		return
	}
	data, _ := entry["data"].(map[string]any)
	if data == nil {
		data = map[string]any{}
	}
	loopID := stringOrEmpty(entry["loop_name"])
	if loopID == "" {
		loopID = "root"
	}
	toolCallID := stringOrEmpty(data["tool_call_id"])
	bridge, bridgeOK := data["bridge"].(map[string]any)
	if toolCallID == "" || !bridgeOK {
		return
	}
	deliveryID := stringOrEmpty(entry["id"])
	projection := FindHistoryProjectionForToolCall(projections, loopID, toolCallID)
	if projection == nil {
		return
	}
	AttachToolBridgeToProjection(projection, map[string]any{"tool_call_id": toolCallID, "delivery_id": deliveryID, "bridge": bridge})
}

func extractUIEntry(entry map[string]any) (toolCallID string, ui map[string]any, isObject bool) {
	if entry == nil {
		return "", nil, false
	}
	data, _ := entry["data"].(map[string]any)
	if data == nil {
		return "", nil, false
	}
	toolCallID = stringOrEmpty(data["tool_call_id"])
	ui, isObject = data["ui"].(map[string]any)
	if !isObject {
		return toolCallID, nil, false
	}
	return toolCallID, cloneMetaObject(ui), true
}

// AttachToolUIBlock appends a tool_ui block to a live state.
func AttachToolUIBlock(state *TurnState, toolCallID string, ui map[string]any) {
	if state == nil || ui == nil {
		return
	}
	var id *string
	if toolCallID != "" {
		id = &toolCallID
	}
	state.Blocks = append(state.Blocks, ContentBlock{Type: ContentToolUI, Content: cloneMetaObject(ui), ToolCallID: id})
}

// AttachToolUIToProjection appends a tool_ui block to a projection.
func AttachToolUIToProjection(projection *TurnProjection, toolCallID string, ui map[string]any) {
	if projection == nil || ui == nil {
		return
	}
	var id *string
	if toolCallID != "" {
		id = &toolCallID
	}
	projection.Blocks = append(projection.Blocks, ContentBlock{Type: ContentToolUI, Content: cloneMetaObject(ui), ToolCallID: id})
}

// ApplyHistoryToolUIEntry updates an owning assistant turn, or creates a
// standalone assistant UI turn when the owner is absent (the latter is needed
// for old histories that persisted UI side-channel rows first).
func ApplyHistoryToolUIEntry(projections *[]TurnProjection, entry map[string]any, nextSequence func() int) {
	if projections == nil || entry == nil {
		return
	}
	toolCallID, ui, uiIsObject := extractUIEntry(entry)
	if !uiIsObject {
		// Python creates a standalone UI turn for malformed/missing metadata and
		// stores an empty object as its content.  Keep that distinction from a
		// JSON null so clients can safely treat the block as a descriptor.
		ui = map[string]any{}
	}
	loopID := stringOrEmpty(entry["loop_name"])
	if loopID == "" {
		loopID = "root"
	}
	if uiIsObject && toolCallID != "" {
		if owner := FindHistoryProjectionForToolCall(*projections, loopID, toolCallID); owner != nil {
			AttachToolUIToProjection(owner, toolCallID, ui)
			return
		}
	}
	entryID := stringOrEmpty(entry["id"])
	if entryID == "" {
		entryID = "tool_ui:" + randomSuffix()
	}
	sequence := nextProjectionSequence(*projections)
	if nextSequence != nil {
		sequence = nextSequence()
	}
	var id *string
	if toolCallID != "" {
		id = &toolCallID
	}
	*projections = append(*projections, TurnProjection{
		ID: entryID, Sequence: sequence, TurnID: entryID, LoopID: loopID,
		Kind: KindMessage, Role: RoleAssistant, Status: StatusCompleted,
		Blocks:    []ContentBlock{{Type: ContentToolUI, Content: cloneMetaObject(ui), ToolCallID: id}},
		ToolCalls: []ToolCallProjection{}, Model: nil, Usage: nil, DurationMS: nil,
	})
}

func nextProjectionSequence(projections []TurnProjection) int {
	max := 0
	for _, projection := range projections {
		if projection.Sequence > max {
			max = projection.Sequence
		}
	}
	return max + 1
}

func randomSuffix() string {
	var raw [8]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "unknown"
	}
	// Python's uuid4().hex[:8] uses eight hexadecimal characters.  Keep the
	// same compact fallback shape so generated turn ids remain comparable
	// across the two projection implementations.
	return hex.EncodeToString(raw[:])[:8]
}

// SanitizeToolResultContent performs the same ordering as Python's builder:
// UI metadata is removed first, then bridge metadata. Callers that also need
// the side-channel values should call the extraction functions directly.
func SanitizeToolResultContent(content string) string {
	withoutUI, _ := ExtractToolUIPayload(content)
	withoutBridge, _ := ExtractToolBridgePayload(withoutUI)
	return withoutBridge
}
