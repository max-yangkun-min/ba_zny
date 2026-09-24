package projections

// Child-fork pause projection helpers. A paused AskUserQuestion in a child
// loop is represented twice: the child tool waits for an answer, while the
// parent Agent/fork call points at that child question. Keeping this logic in
// one helper is important for REST/history and streaming parity.

import (
	"bytes"
	"encoding/json"
	"sort"
	"strconv"
	"strings"
)

// PendingChildPauseMap intentionally matches the Python dictionary shape so
// history/bootstrap callers can persist or inspect it without an adapter.
type PendingChildPauseMap = map[string]map[string]string

// NormalizeChildPause resolves the two payload forms emitted by old and new
// fork code. The returned pause data is a shallow copy and may safely be
// enriched by the caller.
func NormalizeChildPause(payload map[string]any, fallbackChildLoopName string) (pauseToolData map[string]any, childLoopName, childToolCallID, description string) {
	if payload == nil {
		payload = map[string]any{}
	}
	if nested, ok := payload["pause_tool_data"].(map[string]any); ok {
		pauseToolData = pauseCloneObject(nested)
	} else {
		pauseToolData = pauseCloneObject(payload)
	}
	sourceLoop, _ := pauseToolData["source_loop"].(map[string]any)
	if sourceLoop == nil {
		sourceLoop, _ = payload["source_loop"].(map[string]any)
	}
	childLoopName = pauseStringValue(payload["child_loop_name"])
	if childLoopName == "" && sourceLoop != nil {
		childLoopName = pauseStringValue(sourceLoop["name"])
	}
	if childLoopName == "" {
		childLoopName = fallbackChildLoopName
	}
	childToolCallID = pauseStringValue(payload["child_pause_tool_call_id"])
	if childToolCallID == "" {
		childToolCallID = pauseStringValue(pauseToolData["tool_call_id"])
	}
	if sourceLoop != nil {
		description = pauseStringValue(sourceLoop["description"])
	}
	if description == "" {
		description = pauseStringValue(payload["description"])
	}
	if childLoopName != "" && description != "" {
		pauseToolData["source_loop"] = map[string]any{"name": childLoopName, "description": description}
	}
	// Keep the resolved identifiers on the returned object.  The public helper
	// is intentionally re-normalizing (so callers can pass either an event or
	// a nested pause object), and without these fields an old payload that kept
	// `child_pause_tool_call_id` only at the event level would lose its id on the
	// second normalization pass.
	if childLoopName != "" {
		if _, exists := pauseToolData["child_loop_name"]; !exists {
			pauseToolData["child_loop_name"] = childLoopName
		}
	}
	if childToolCallID != "" {
		if _, exists := pauseToolData["tool_call_id"]; !exists {
			pauseToolData["tool_call_id"] = childToolCallID
		}
	}
	return pauseToolData, childLoopName, childToolCallID, description
}

// ParseChildPauseEntry extracts a persisted child_pause entry.
func ParseChildPauseEntry(entry map[string]any) (parentLoopName, parentToolCallID string, pausePayload map[string]any, ok bool) {
	data, _ := entry["data"].(map[string]any)
	if data == nil {
		return "", "", nil, false
	}
	pausePayload, ok = data["pause_tool_data"].(map[string]any)
	if !ok {
		return "", "", nil, false
	}
	parentLoopName = pauseStringValue(entry["loop_name"])
	if parentLoopName == "" {
		parentLoopName = "root"
	}
	parentToolCallID = pauseStringValue(data["parent_fork_tool_call_id"])
	// Persisted writers have historically placed child identifiers and
	// source-loop metadata either beside or inside pause_tool_data. Normalize
	// both shapes before the history reducer consumes the payload.
	normalized := pauseCloneObject(pausePayload)
	for _, key := range []string{"child_loop_name", "child_pause_tool_call_id", "description", "source_loop"} {
		if _, exists := normalized[key]; !exists {
			if value, exists := data[key]; exists {
				normalized[key] = value
			}
		}
	}
	return parentLoopName, parentToolCallID, normalized, true
}

// CollectPendingChildPauses folds child_pause and ask_user_answer entries in
// order, leaving only currently unanswered questions.
func CollectPendingChildPauses(entries []map[string]any) PendingChildPauseMap {
	pending := PendingChildPauseMap{}
	for _, entry := range entries {
		kind := pauseStringValue(entry["kind"])
		if kind == "" {
			kind = "message"
		}
		if kind == "child_pause" {
			parentLoop, parentTool, payload, ok := ParseChildPauseEntry(entry)
			if !ok {
				continue
			}
			_, childLoop, childTool, description := NormalizeChildPause(payload, "")
			if childTool == "" {
				continue
			}
			pending[childTool] = map[string]string{
				"parent_loop_name":    parentLoop,
				"parent_tool_call_id": parentTool,
				"child_loop_name":     childLoop,
				"child_tool_call_id":  childTool,
				"description":         description,
			}
			continue
		}
		if kind == "ask_user_answer" {
			data, _ := entry["data"].(map[string]any)
			if data == nil {
				continue
			}
			if id := pauseStringValue(data["tool_call_id"]); id != "" {
				delete(pending, id)
			}
		}
	}
	return pending
}

// ApplyChildPause updates both parent and child mutable turns. `parentTurn`
// and `childTurn` may be *TurnState or *TurnProjection; accepting both keeps
// the helper usable in live and rebuilt-history paths.
func ApplyChildPause(parentTurn, childTurn any, parentLoopName, parentToolCallID string, pausePayload map[string]any, displayNameResolver func(string) string, pending PendingChildPauseMap) {
	if displayNameResolver == nil {
		displayNameResolver = func(name string) string { return name }
	}
	pauseData, childLoop, childTool, description := NormalizeChildPause(pausePayload, "")
	if childTool == "" {
		return
	}
	if pending != nil {
		pending[childTool] = map[string]string{
			"parent_loop_name":    parentLoopName,
			"parent_tool_call_id": parentToolCallID,
			"child_loop_name":     childLoop,
			"child_tool_call_id":  childTool,
			"description":         description,
		}
	}
	ApplyChildPauseToChild(childTurn, pauseData, childLoop, childTool, description, displayNameResolver)
	ApplyChildPauseToParent(parentTurn, parentToolCallID, childLoop, childTool, description, displayNameResolver)
}

func ApplyChildPauseToChild(turn any, pauseToolData map[string]any, childLoopName, childToolCallID, description string, displayNameResolver func(string) string) {
	if childToolCallID == "" {
		return
	}
	ApplyAskUserPauseToTurn(turn, pauseToolData, childToolCallID, childLoopName, description, displayNameResolver)
}

// ApplyAskUserPauseToTurn marks a local AskUserQuestion as awaiting_answer
// and creates the synthetic tool result consumed by the UI question card.
func ApplyAskUserPauseToTurn(turn any, pauseToolData map[string]any, toolCallID, childLoopName, description string, displayNameResolver func(string) string) {
	if toolCallID == "" || !validMutableTurn(turn) {
		return
	}
	if displayNameResolver == nil {
		displayNameResolver = func(name string) string { return name }
	}
	pauseName := asString(pauseToolData["name"])
	if pauseName == "" {
		pauseName = "AskUserQuestion"
	}
	toolName := lastComponent(pauseName, ":")
	displayName := ""
	arguments := ""
	_, calls, _ := pauseTurnSlices(turn)
	for _, call := range *calls {
		if call.ID == toolCallID {
			if call.ToolName != "" {
				toolName = call.ToolName
			}
			displayName = call.DisplayName
			arguments = call.Arguments
			break
		}
	}
	if displayName == "" {
		displayName = displayNameResolver(toolName)
	}
	if arguments == "" {
		arguments = pausePythonJSON(pauseArgumentsValue(pauseToolData["arguments"]))
	}
	arguments = pauseSpacedJSON(arguments)
	result := askUserResultFromPausePayload(pauseToolData, childLoopName, description)
	pauseUpsertToolCall(turn, toolCallID, toolName, arguments, displayName)
	pauseSetToolCallStatus(turn, toolCallID, ToolAwaitingAnswer, result, nil)
	pauseUpsertToolResultBlock(turn, toolCallID, result, toolName, displayName)
}

func ApplyChildPauseToParent(parentTurn any, parentToolCallID, childLoopName, childToolCallID, description string, displayNameResolver func(string) string) {
	if parentToolCallID == "" || !validMutableTurn(parentTurn) {
		return
	}
	if displayNameResolver == nil {
		displayNameResolver = func(name string) string { return name }
	}
	pauseUpsertToolCall(parentTurn, parentToolCallID, "Agent", "", displayNameResolver("Agent"))
	ref := &PendingQuestionRef{ChildLoopName: childLoopName, ChildToolCallID: childToolCallID}
	if description != "" {
		ref.Description = &description
	}
	pauseSetToolCallStatus(parentTurn, parentToolCallID, ToolAwaitingAnswer, nil, ref)
}

// ClearChildPause marks both sides done. Lookups return either *TurnState or
// *TurnProjection; absent loops are harmless and do not remove other pending
// questions.
func ClearChildPause(answerToolCallID string, pending PendingChildPauseMap, parentTurnLookup, childTurnLookup func(string) any) {
	if answerToolCallID == "" || pending == nil {
		return
	}
	value, ok := pending[answerToolCallID]
	if !ok {
		return
	}
	delete(pending, answerToolCallID)
	if childTurnLookup != nil {
		ClearAskUserPause(childTurnLookup(value["child_loop_name"]), value["child_tool_call_id"])
	}
	if parentTurnLookup != nil {
		pauseSetToolCallStatus(parentTurnLookup(value["parent_loop_name"]), value["parent_tool_call_id"], ToolDone, nil, nil)
	}
}

func ClearAskUserPause(turn any, toolCallID string) {
	restoreAnsweredAskUserJSON(turn, toolCallID)
	pauseSetToolCallStatus(turn, toolCallID, ToolDone, nil, nil)
}

func restoreAnsweredAskUserJSON(turn any, toolCallID string) {
	blocks, calls, ok := pauseTurnSlices(turn)
	if !ok || toolCallID == "" {
		return
	}
	for i := range *calls {
		if (*calls)[i].ID == toolCallID {
			(*calls)[i].Arguments = pauseCompactJSON((*calls)[i].Arguments)
		}
	}
	for i := range *blocks {
		block := &(*blocks)[i]
		if block.ToolCallID == nil || *block.ToolCallID != toolCallID || (block.Type != ContentToolUse && block.Type != ContentToolResult) {
			continue
		}
		if content, ok := block.Content.(string); ok {
			block.Content = pauseCompactJSON(content)
		}
	}
}

func pauseCompactJSON(value string) string {
	var out bytes.Buffer
	if json.Compact(&out, []byte(value)) != nil {
		return value
	}
	return out.String()
}

func pauseSpacedJSON(value string) string {
	compact := pauseCompactJSON(value)
	if !json.Valid([]byte(compact)) {
		return value
	}
	var out strings.Builder
	inString, escaped := false, false
	for _, char := range compact {
		if inString {
			out.WriteRune(char)
			if escaped {
				escaped = false
			} else if char == '\\' {
				escaped = true
			} else if char == '"' {
				inString = false
			}
			continue
		}
		out.WriteRune(char)
		if char == '"' {
			inString = true
		} else if char == ',' || char == ':' {
			out.WriteByte(' ')
		}
	}
	return out.String()
}

func askUserResultFromPausePayload(pauseToolData map[string]any, childLoopName, description string) string {
	arguments := pauseObjectOrEmpty(pauseToolData["arguments"])
	questions := arguments["questions"]
	if questions == nil {
		questions = []any{}
	}
	// Build the two known object levels explicitly. Python's json.dumps keeps
	// insertion order (`questions` then `source_loop`, and `loop_name` then
	// `description`), which is observable because this synthetic result is a
	// string stored in history. Generic map encoding would sort those keys.
	questionsJSON := pausePythonJSON(questions)
	result := `{"questions": ` + questionsJSON
	if childLoopName != "" {
		result += `, "source_loop": {"loop_name": ` + pausePythonJSON(childLoopName) + `, "description": ` + pausePythonJSON(description) + "}"
	}
	return result + "}"
}

func pauseObjectOrEmpty(value any) map[string]any {
	if object, ok := value.(map[string]any); ok && object != nil {
		return object
	}
	return map[string]any{}
}

func pauseArgumentsValue(value any) any {
	if value == nil {
		return map[string]any{}
	}
	switch x := value.(type) {
	case bool:
		if !x {
			return map[string]any{}
		}
	case string:
		if x == "" {
			return map[string]any{}
		}
	case json.Number:
		if x == "0" || x == "0.0" {
			return map[string]any{}
		}
	case float64:
		if x == 0 {
			return map[string]any{}
		}
	case float32:
		if x == 0 {
			return map[string]any{}
		}
	case []any:
		if len(x) == 0 {
			return map[string]any{}
		}
	case map[string]any:
		if len(x) == 0 {
			return map[string]any{}
		}
	}
	return value
}

// pauseStringValue follows the history payload's `str(value or "")`
// normalization for scalar values while avoiding surprising map/slice text
// in identifiers. Runtime JSON decoders normally provide strings, but old
// fixtures occasionally contain numeric IDs.
func pauseStringValue(value any) string {
	if value == nil {
		return ""
	}
	switch x := value.(type) {
	case string:
		return x
	case bool:
		if !x {
			return ""
		}
		return "true"
	case json.Number:
		return x.String()
	case float64:
		return strings.TrimRight(strings.TrimRight(strconv.FormatFloat(x, 'f', 6, 64), "0"), ".")
	case float32:
		return strings.TrimRight(strings.TrimRight(strconv.FormatFloat(float64(x), 'f', 6, 32), "0"), ".")
	default:
		return ""
	}
}

func validMutableTurn(turn any) bool {
	switch value := turn.(type) {
	case *TurnState:
		return value != nil
	case *TurnProjection:
		return value != nil
	default:
		return false
	}
}

func pauseTurnSlices(turn any) (*[]ContentBlock, *[]ToolCallProjection, bool) {
	switch value := turn.(type) {
	case *TurnState:
		if value == nil {
			return nil, nil, false
		}
		return &value.Blocks, &value.ToolCalls, true
	case *TurnProjection:
		if value == nil {
			return nil, nil, false
		}
		return &value.Blocks, &value.ToolCalls, true
	default:
		return nil, nil, false
	}
}

func pauseUpsertToolCall(turn any, toolCallID, toolName, arguments, displayName string) {
	blocks, calls, ok := pauseTurnSlices(turn)
	if !ok || toolCallID == "" {
		return
	}
	for i := range *calls {
		if (*calls)[i].ID != toolCallID {
			continue
		}
		if toolName != "" {
			(*calls)[i].ToolName = toolName
		}
		if displayName != "" {
			(*calls)[i].DisplayName = displayName
		}
		if arguments != "" {
			(*calls)[i].Arguments = arguments
		}
		goto block
	}
	*calls = append(*calls, ToolCallProjection{ID: toolCallID, ToolName: toolName, DisplayName: displayName, Arguments: arguments, Status: ToolPending})

block:
	for i := range *blocks {
		if (*blocks)[i].Type != ContentToolUse || (*blocks)[i].ToolCallID == nil || *(*blocks)[i].ToolCallID != toolCallID {
			continue
		}
		if arguments != "" {
			(*blocks)[i].Content = arguments
		}
		if toolName != "" {
			(*blocks)[i].ToolName = pauseStringPtr(toolName)
		}
		if displayName != "" {
			(*blocks)[i].DisplayName = pauseStringPtr(displayName)
		}
		return
	}
	*blocks = append(*blocks, pauseNewToolBlock(ContentToolUse, arguments, toolCallID, toolName, displayName))
}

func pauseSetToolCallStatus(turn any, toolCallID string, status ToolCallStatus, result any, ref *PendingQuestionRef) {
	_, calls, ok := pauseTurnSlices(turn)
	if !ok || toolCallID == "" {
		return
	}
	for i := range *calls {
		if (*calls)[i].ID == toolCallID {
			(*calls)[i].Status = status
			(*calls)[i].Result = result
			(*calls)[i].PendingQuestionRef = ref
			return
		}
	}
}

func pauseStringPtr(value string) *string { return &value }

func pauseCloneObject(value map[string]any) map[string]any {
	if value == nil {
		return nil
	}
	out := make(map[string]any, len(value))
	for key, item := range value {
		out[key] = item
	}
	return out
}

func pauseUpsertToolResultBlock(turn any, toolCallID, result, toolName, displayName string) {
	blocks, _, ok := pauseTurnSlices(turn)
	if !ok || toolCallID == "" {
		return
	}
	for i := range *blocks {
		if (*blocks)[i].Type == ContentToolResult && (*blocks)[i].ToolCallID != nil && *(*blocks)[i].ToolCallID == toolCallID {
			(*blocks)[i].Content = result
			return
		}
	}
	*blocks = append(*blocks, pauseNewToolBlock(ContentToolResult, result, toolCallID, toolName, displayName))
}

func pauseNewToolBlock(blockType ContentBlockType, content any, toolCallID, toolName, displayName string) ContentBlock {
	block := ContentBlock{Type: blockType, Content: content}
	if toolCallID != "" {
		block.ToolCallID = pauseStringPtr(toolCallID)
	}
	if toolName != "" {
		block.ToolName = pauseStringPtr(toolName)
	}
	if displayName != "" {
		block.DisplayName = pauseStringPtr(displayName)
	}
	return block
}

// pythonJSON emits ensure_ascii=False and Python's default separators. It is
// used for JSON strings nested inside tool results, where whitespace is part
// of the persisted string and therefore cannot be discarded.
func pausePythonJSON(value any) string {
	// Go maps do not retain insertion order.  AskUserQuestion payloads do,
	// however, have a stable schema order in Python (question/header/options/
	// multiSelect, then label/description).  Encode recursively with that
	// order so JSON strings nested inside a projection remain byte-for-byte
	// compatible with Python's ``json.dumps(..., ensure_ascii=False)``.
	encoded, err := encodePauseJSON(value)
	if err != nil {
		return "{}"
	}
	return encoded
}

func encodePauseJSON(value any) (string, error) {
	if value == nil {
		return "null", nil
	}
	switch x := value.(type) {
	case map[string]any:
		keys := pauseJSONKeys(x)
		var out strings.Builder
		out.WriteByte('{')
		for i, key := range keys {
			if i > 0 {
				out.WriteString(", ")
			}
			keyJSON, err := pauseJSONString(key)
			if err != nil {
				return "", err
			}
			valueJSON, err := encodePauseJSON(x[key])
			if err != nil {
				return "", err
			}
			out.WriteString(keyJSON)
			out.WriteString(": ")
			out.WriteString(valueJSON)
		}
		out.WriteByte('}')
		return out.String(), nil
	case []any:
		var out strings.Builder
		out.WriteByte('[')
		for i, item := range x {
			if i > 0 {
				out.WriteString(", ")
			}
			itemJSON, err := encodePauseJSON(item)
			if err != nil {
				return "", err
			}
			out.WriteString(itemJSON)
		}
		out.WriteByte(']')
		return out.String(), nil
	case []map[string]any:
		items := make([]any, len(x))
		for i := range x {
			items[i] = x[i]
		}
		return encodePauseJSON(items)
	}
	// Normalize numeric values exactly as the rest of the projection package
	// does, then disable Go's HTML escaping for strings such as "<订单>".
	normalized, err := marshalPythonValue(value)
	if err != nil {
		return "", err
	}
	var decoded any
	if err := decodeUseNumber(normalized, &decoded); err != nil {
		return "", err
	}
	if text, ok := decoded.(string); ok {
		return pauseJSONString(text)
	}
	var encoded bytes.Buffer
	encoder := json.NewEncoder(&encoded)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(decoded); err != nil {
		return "", err
	}
	return strings.TrimSuffix(encoded.String(), "\n"), nil
}

func pauseJSONString(value string) (string, error) {
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return "", err
	}
	return strings.TrimSuffix(out.String(), "\n"), nil
}

func pauseJSONKeys(value map[string]any) []string {
	preferred := []string{"questions", "question", "header", "options", "multiSelect", "multi_select", "label", "description", "source_loop", "loop_name", "name", "tool_call_id", "child_loop_name", "child_pause_tool_call_id", "parent_fork_tool_call_id"}
	seen := make(map[string]bool, len(value))
	keys := make([]string, 0, len(value))
	for _, key := range preferred {
		if _, ok := value[key]; ok {
			keys = append(keys, key)
			seen[key] = true
		}
	}
	rest := make([]string, 0, len(value)-len(keys))
	for key := range value {
		if !seen[key] {
			rest = append(rest, key)
		}
	}
	sort.Strings(rest)
	return append(keys, rest...)
}
