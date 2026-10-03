package llm

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
)

// MessageOptions describes the provider-facing form of one request. Image URLs
// in session history are resolved only for a model that can accept images.
type MessageOptions struct {
	ReplayReasoning        bool
	ReplayReasoningDetails bool
	ReasoningContent       bool
	SupportsVision         bool
	ToolResultImageMode    string
	ResolveImageURL        func(string) (string, error)
}

// NormalizeMessages is the only boundary from conversation messages to
// provider messages. It removes history metadata, handles images, and repairs
// interrupted tool batches without changing the durable conversation.
func NormalizeMessages(messages []any, options MessageOptions) ([]any, error) {
	result := make([]any, 0, len(messages))
	seenIDs := make(map[string]bool)
	reservedIDs := make(map[string]bool)
	for _, raw := range messages {
		if message, ok := raw.(map[string]any); ok && message["role"] == "assistant" {
			for _, id := range toolCallIDs(message["tool_calls"]) {
				reservedIDs[id] = true
			}
		}
	}
	for index := 0; index < len(messages); index++ {
		message, ok := messages[index].(map[string]any)
		if !ok {
			return nil, errors.New("conversation message must be an object")
		}
		if message["role"] == "tool" { // orphan result
			continue
		}
		prepared, err := normalizeMessage(message, options)
		if err != nil {
			return nil, err
		}
		result = append(result, prepared)
		if message["role"] != "assistant" {
			continue
		}
		ids, renames, err := normalizeToolCalls(prepared, index, seenIDs, reservedIDs)
		if err != nil {
			return nil, err
		}
		if len(ids) == 0 {
			continue
		}
		paired := make(map[string]bool, len(ids))
		var toolImages []any
		for index+1 < len(messages) {
			following, ok := messages[index+1].(map[string]any)
			if !ok || following["role"] != "tool" {
				break
			}
			index++
			originalID, _ := following["tool_call_id"].(string)
			queue := renames[originalID]
			if len(queue) == 0 {
				continue
			}
			id := queue[0]
			renames[originalID] = queue[1:]
			tool, err := normalizeMessage(following, options)
			if err != nil {
				return nil, err
			}
			tool["tool_call_id"] = id
			toolImages = append(toolImages, placeToolImages(tool, options)...)
			result = append(result, tool)
			paired[id] = true
		}
		for _, id := range ids {
			if !paired[id] {
				result = append(result, map[string]any{"role": "tool", "tool_call_id": id,
					"content": "工具没有返回结果（上一轮被中断）。如果仍需要这一步，请重新调用。"})
			}
		}
		if len(toolImages) > 0 {
			result = append(result, map[string]any{"role": "user", "content": append([]any{
				map[string]any{"type": "text", "text": "<system-reminder>\n<tool-observation>\n以下图片来自上一条工具调用结果，不是用户的新请求。\n请把它当作当前任务的观察材料，继续完成当前任务，不要重新开始。\n</tool-observation>\n</system-reminder>"},
			}, toolImages...)})
		}
	}
	return mergeAdjacentUsers(result), nil
}

// Reserve existing IDs before allocating replacements so a repaired call never
// takes an ID belonging to a later call. Result queues are local to one batch.
func normalizeToolCalls(message map[string]any, messageIndex int, seen, reserved map[string]bool) ([]string, map[string][]string, error) {
	ids := toolCallIDs(message["tool_calls"])
	renames := make(map[string][]string, len(ids))
	for order, original := range ids {
		id := original
		if seen[id] {
			for suffix := order; ; suffix++ {
				id = fmt.Sprintf("%s_%d", original, suffix)
				if !seen[id] && !reserved[id] {
					break
				}
			}
		}
		ids[order] = id
		seen[id] = true
		renames[original] = append(renames[original], id)
	}
	index := 0
	var normalizedIDs []string
	normalizeID := func(original string, order int) string {
		var id string
		if original != "" {
			id = ids[index]
			index++
		} else {
			// Anonymous results cannot be correlated with these calls. Leave
			// them out of renames so the caller supplies interrupted results.
			base := fmt.Sprintf("call_%d_%d", messageIndex, order)
			id = base
			for suffix := 0; seen[id] || reserved[id]; suffix++ {
				id = fmt.Sprintf("%s_%d", base, suffix)
			}
			seen[id] = true
		}
		normalizedIDs = append(normalizedIDs, id)
		return id
	}
	rewrite := func(call map[string]any, order int) (map[string]any, error) {
		if call == nil {
			return nil, nil
		}
		copyCall := maps.Clone(call)
		delete(copyCall, "display_name")
		if _, present := copyCall["type"]; !present {
			copyCall["type"] = "function"
		}
		function, _ := call["function"].(map[string]any)
		copyFunction := maps.Clone(function)
		if copyFunction == nil {
			copyFunction = make(map[string]any)
		}
		if _, present := copyFunction["name"]; !present {
			copyFunction["name"] = ""
		}
		arguments, err := normalizeToolArguments(copyFunction["arguments"])
		if err != nil {
			return nil, err
		}
		copyFunction["arguments"] = arguments
		copyCall["function"] = copyFunction
		id, _ := call["id"].(string)
		copyCall["id"] = normalizeID(id, order)
		return copyCall, nil
	}
	switch calls := message["tool_calls"].(type) {
	case []any:
		cloned := slices.Clone(calls)
		for i, raw := range cloned {
			if call, ok := raw.(map[string]any); ok {
				var err error
				cloned[i], err = rewrite(call, i)
				if err != nil {
					return nil, nil, err
				}
			}
		}
		message["tool_calls"] = cloned
	case []map[string]any:
		cloned := slices.Clone(calls)
		for i, call := range cloned {
			var err error
			cloned[i], err = rewrite(call, i)
			if err != nil {
				return nil, nil, err
			}
		}
		message["tool_calls"] = cloned
	case []ToolCall:
		cloned := slices.Clone(calls)
		for i, call := range cloned {
			cloned[i].ID = normalizeID(call.ID, i)
			arguments, _ := normalizeToolArguments(call.Function.Arguments)
			cloned[i].Function.Arguments = arguments.(string)
		}
		message["tool_calls"] = cloned
	}
	return normalizedIDs, renames, nil
}

// Partial stream arguments are retained in history. Repair the request copy,
// preserving malformed text so the model can decide whether to retry it.
func normalizeToolArguments(value any) (any, error) {
	switch arguments := value.(type) {
	case nil:
		return "{}", nil
	case map[string]any:
		encoded, err := json.Marshal(arguments)
		if err != nil {
			return nil, fmt.Errorf("encode tool call arguments: %w", err)
		}
		return string(encoded), nil
	case string:
		if arguments == "" {
			return "{}", nil
		}
		if !json.Valid([]byte(arguments)) {
			encoded, _ := json.Marshal(map[string]any{
				"error":                        "你的工具调用参数 JSON 格式错误，无法解析。原始参数保存在 original_malformed_arguments 中，请检查并重新发起正确的工具调用。",
				"original_malformed_arguments": arguments,
			})
			return string(encoded), nil
		}
	default:
		return "{}", nil
	}
	return value, nil
}

// Merge after tool image placement so the observation stays after every result
// and joins any following context contributions and user input in their order.
func mergeAdjacentUsers(messages []any) []any {
	result := messages[:0]
	for _, raw := range messages {
		message := raw.(map[string]any)
		if message["role"] == "user" {
			if message["content"] == nil {
				message["content"] = ""
			}
			if len(result) > 0 {
				previous := result[len(result)-1].(map[string]any)
				if previous["role"] == "user" {
					first, firstText := previous["content"].(string)
					second, secondText := message["content"].(string)
					if firstText && secondText {
						separator := ""
						if first != "" && second != "" {
							separator = "\n\n"
						}
						previous["content"] = first + separator + second
					} else {
						parts := make([]any, 0)
						for _, content := range []any{previous["content"], message["content"]} {
							if values, ok := content.([]any); ok {
								parts = append(parts, values...)
							} else {
								parts = append(parts, map[string]any{"type": "text", "text": fmt.Sprint(content)})
							}
						}
						previous["content"] = parts
					}
					continue
				}
			}
		}
		result = append(result, message)
	}
	return result
}

// Tool results stay contiguous (including repaired missing results). Providers
// using user_message receive one observation after the complete tool batch.
func placeToolImages(message map[string]any, options MessageOptions) []any {
	parts, ok := message["content"].([]any)
	if !ok || options.SupportsVision && options.ToolResultImageMode == "inline" {
		return nil
	}
	var text []string
	var images []any
	for _, raw := range parts {
		part, _ := raw.(map[string]any)
		switch part["type"] {
		case "text":
			value, _ := part["text"].(string)
			text = append(text, value)
		case "image", "image_url":
			if options.SupportsVision && (options.ToolResultImageMode == "" || options.ToolResultImageMode == "user_message") {
				images = append(images, part)
			}
		}
	}
	message["content"] = strings.Join(text, "\n")
	return images
}

func normalizeMessage(original map[string]any, options MessageOptions) (map[string]any, error) {
	role, _ := original["role"].(string)
	var keys []string
	switch role {
	case "system", "developer", "user":
		keys = []string{"role", "content"}
	case "assistant":
		keys = []string{"role", "content", "tool_calls", "_reasoning", "_reasoning_details", "reasoning_details"}
	case "tool":
		keys = []string{"role", "content", "tool_call_id"}
	default:
		return nil, fmt.Errorf("unsupported conversation role %q", role)
	}
	message := make(map[string]any, len(keys))
	for _, key := range keys {
		if value, ok := original[key]; ok {
			message[key] = value
		}
	}
	// The Python request boundary filled absent/null content for every role.
	if message["content"] == nil {
		message["content"] = ""
	}
	if runtime, ok := original["_runtime_content"]; ok && role == "user" {
		message["content"] = runtime
	}
	if parts, ok := message["content"].([]any); ok {
		clean := make([]any, 0, len(parts))
		for _, value := range parts {
			part, ok := value.(map[string]any)
			if !ok {
				clean = append(clean, value)
				continue
			}
			typeName, _ := part["type"].(string)
			if typeName != "image_url" && typeName != "image" {
				clean = append(clean, part)
				continue
			}
			if !options.SupportsVision || role == "tool" && options.ToolResultImageMode == "disabled" {
				if role == "user" {
					path := "直接上传的图片"
					if image, ok := part["image_url"].(map[string]any); ok {
						if source, ok := image["source_path"].(string); ok && source != "" {
							path = source
						}
					}
					clean = append(clean, map[string]any{"type": "text", "text": "[图片未发送给模型: " + path + "]\n原因: 当前模型不支持图片输入。图片已保存到工作区路径: " + path})
				}
				continue
			}
			if typeName != "image_url" {
				clean = append(clean, part)
				continue
			}
			image, ok := part["image_url"].(map[string]any)
			if !ok {
				clean = append(clean, part)
				continue
			}
			url, _ := image["url"].(string)
			if options.ResolveImageURL != nil {
				resolved, err := options.ResolveImageURL(url)
				if err != nil {
					return nil, err
				}
				url = resolved
			}
			// Match ImageAssetStore.materialize: display metadata belongs to
			// history. Strict providers accept only URL and optional detail.
			copyImage := map[string]any{"url": url}
			if detail, present := image["detail"]; present {
				copyImage["detail"] = detail
			}
			clean = append(clean, map[string]any{"type": "image_url", "image_url": copyImage})
		}
		if len(clean) == 0 && role != "user" {
			message["content"] = ""
		} else {
			message["content"] = clean
		}
	}
	return PrepareMessage(message, options.ReplayReasoning, options.ReasoningContent, options.ReplayReasoningDetails), nil
}

func toolCallIDs(value any) []string {
	calls := make([]any, 0)
	switch typed := value.(type) {
	case []any:
		calls = typed
	case []map[string]any:
		for _, call := range typed {
			calls = append(calls, call)
		}
	case []ToolCall:
		for _, call := range typed {
			calls = append(calls, map[string]any{"id": call.ID})
		}
	}
	ids := make([]string, 0, len(calls))
	for _, value := range calls {
		call, ok := value.(map[string]any)
		if !ok {
			continue
		}
		id, _ := call["id"].(string)
		if id != "" {
			ids = append(ids, id)
		}
	}
	return ids
}

// PrepareMessage removes history-only reasoning and applies the provider's
// reasoning replay dialect before an OpenAI-compatible request.
func PrepareMessage(original map[string]any, replay, reasoningContent, replayDetails bool) map[string]any {
	message := make(map[string]any, len(original))
	for key, value := range original {
		message[key] = value
	}
	reasoning, _ := message["_reasoning"].(string)
	delete(message, "_reasoning")
	details := reasoningDetails(message["_reasoning_details"])
	if len(details) == 0 {
		details = reasoningDetails(message["reasoning_details"])
	}
	delete(message, "_reasoning_details")
	delete(message, "reasoning_details")
	if message["role"] != "assistant" || !replay {
		return message
	}
	if replayDetails && len(details) > 0 {
		message["reasoning_details"] = mergeReasoningDetails(nil, details)
		return message
	}
	if reasoningContent {
		if reasoning != "" || message["tool_calls"] != nil {
			message["reasoning_content"] = reasoning
		}
	} else if reasoning != "" {
		message["reasoning"] = reasoning
	}
	return message
}
