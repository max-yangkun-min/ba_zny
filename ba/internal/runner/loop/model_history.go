package loop

import (
	"encoding/json"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/pycompat"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
)

const deprecatedPrefix = "[已作废 · whatif 重跑] "
const interruptedToolContent = `{"error": "执行已被中止（用户选择了停止）。"}`

func modelHistory(entries []sessions.Entry) []any {
	entries = sessions.FilterModelImages(entries)
	deprecated := deprecatedHistoryIDs(entries)
	entries = sessions.FoldPlanningEntries(entries)
	byEntry, byCall, supersededContexts := collectArchivedResults(entries)
	entries = sessions.FoldCompactionEntries(entries)
	entries = applyArchivedResults(entries, byEntry, byCall, supersededContexts)
	root := make([]sessions.Entry, 0, len(entries))
	for _, entry := range entries {
		if entry.LoopName == "" || entry.LoopName == "root" {
			root = append(root, entry)
		}
	}
	return repairToolSequences(entriesToMessages(root, false, deprecated))
}

func modelChildHistory(entries []sessions.Entry, loopName string) (contextMessages, interactionMessages []any) {
	entries = sessions.FilterModelImages(entries)
	var contexts, interactions []sessions.Entry
	for _, entry := range entries {
		if entry.LoopName != loopName {
			continue
		}
		if entry.Kind == "context" {
			contexts = append(contexts, entry)
		} else if entry.Kind != "tool_result_archive" {
			interactions = append(interactions, entry)
		}
	}
	for _, entry := range entries {
		if entry.Kind == "tool_result_archive" {
			interactions = append(interactions, entry)
		}
	}
	return entriesToMessages(contexts, true, nil), entriesToMessages(restoreArchivedResults(interactions), true, nil)
}

func deprecatedHistoryIDs(entries []sessions.Entry) map[string]bool {
	result := map[string]bool{}
	for _, entry := range entries {
		switch entry.Kind {
		case "mark_deprecated":
			for _, id := range entry.EntryIDs {
				result[id] = true
			}
		case "restore_deprecated":
			for _, id := range entry.EntryIDs {
				delete(result, id)
			}
		}
	}
	return result
}

func entryData(entry sessions.Entry) map[string]any {
	var data map[string]any
	_ = json.Unmarshal(entry.Extra["data"], &data)
	return data
}

func restoreArchivedResults(entries []sessions.Entry) []sessions.Entry {
	byEntry, byCall, supersededContexts := collectArchivedResults(entries)
	return applyArchivedResults(entries, byEntry, byCall, supersededContexts)
}

func collectArchivedResults(entries []sessions.Entry) (map[string]string, map[string]string, map[string]bool) {
	byEntry, byCall := map[string]string{}, map[string]string{}
	supersededContexts := map[string]bool{}
	for _, entry := range entries {
		if entry.Kind != "tool_result_archive" && entry.Kind != "compaction" {
			continue
		}
		entryPayload := entryData(entry)
		if rawSuperseded, ok := entryPayload["superseded_context_entry_ids"].([]any); ok {
			for _, rawID := range rawSuperseded {
				if id, ok := rawID.(string); ok && id != "" {
					supersededContexts[id] = true
				}
			}
		}
		items, _ := entryPayload["archived_tool_calls"].([]any)
		for _, value := range items {
			item, _ := value.(map[string]any)
			content, ok := item["replacement_content"].(string)
			if !ok {
				continue
			}
			if id, _ := item["entry_id"].(string); id != "" {
				byEntry[id] = content
			} else if id, _ := item["tool_call_id"].(string); id != "" {
				byCall[id] = content
			}
		}
	}
	return byEntry, byCall, supersededContexts
}

func applyArchivedResults(entries []sessions.Entry, byEntry, byCall map[string]string, supersededContexts map[string]bool) []sessions.Entry {
	result := make([]sessions.Entry, 0, len(entries))
	for _, entry := range entries {
		if entry.Kind == "tool_result_archive" {
			continue
		}
		if entry.Kind == "context" && entry.ID != "" && supersededContexts[entry.ID] {
			continue
		}
		if len(byEntry)+len(byCall) > 0 {
			var message map[string]any
			if entry.Kind == "context" && entry.ID != "" {
				if content, ok := byEntry[entry.ID]; ok && json.Unmarshal(entry.Message, &message) == nil {
					message["content"] = content
					entry.Message, _ = json.Marshal(message)
				}
			} else if json.Unmarshal(entry.Message, &message) == nil && message["role"] == "tool" {
				id, _ := message["tool_call_id"].(string)
				content, ok := byEntry[entry.ID]
				if !ok {
					content, ok = byCall[id]
				}
				if ok {
					message["content"] = content
					entry.Message, _ = json.Marshal(message)
				}
			} else if entry.Kind == "tool_result" {
				data := entryData(entry)
				id, _ := data["tool_call_id"].(string)
				content, ok := byEntry[entry.ID]
				if !ok {
					content, ok = byCall[id]
				}
				if ok {
					data["content"] = content
					entry.Extra = cloneExtra(entry.Extra)
					entry.Extra["data"], _ = json.Marshal(data)
				}
			}
		}
		result = append(result, entry)
	}
	return result
}

func cloneExtra(original map[string]json.RawMessage) map[string]json.RawMessage {
	copy := make(map[string]json.RawMessage, len(original)+1)
	for key, value := range original {
		copy[key] = value
	}
	return copy
}

func entriesToMessages(entries []sessions.Entry, includeNonRoot bool, deprecated map[string]bool) []any {
	entries = sessions.ReplaceContextSnapshots(entries)
	result := make([]any, 0, len(entries))
	for _, entry := range entries {
		if sessions.IsRetiredModelContext(entry) {
			continue
		}
		var rawMessage map[string]any
		if json.Unmarshal(entry.Message, &rawMessage) == nil && rawMessage != nil {
			message := sessions.RuntimeMessage(rawMessage)
			if message["role"] == "tool" {
				if rawMessage["replayed_fallback"] == true {
					message["content"] = prependHeaderToContent(message["content"], "以下是录制时的替代结果；没有确认本次工具执行成功。")
				}
				if rawMessage["replay_attempt"] == true {
					message["replay_attempt"] = true
				}
			}
			if message["role"] == "assistant" && pycompat.Truthy(message["_error"]) && strings.TrimSpace(contentText(message["content"])) == "" {
				continue
			}
			if entry.Kind == "context" {
				message["content"] = sessions.ModelContextContent(entry, message["content"])
				message["_context"] = true
			}
			if entry.ID != "" {
				message["_entry_id"] = entry.ID
				if deprecated[entry.ID] {
					message["content"] = prefixDeprecated(message["content"])
				}
			}
			applyEntryMessageTimestamp(entry, rawMessage, message)
			result = append(result, message)
			continue
		}
		if entry.Kind != "ask_user_answer" && entry.Kind != "tool_result" {
			continue
		}
		if !includeNonRoot && entry.LoopName != "" && entry.LoopName != "root" {
			continue
		}
		payload := entryData(entry)
		id, _ := payload["tool_call_id"].(string)
		if id == "" {
			continue
		}
		var content any
		if entry.Kind == "tool_result" {
			if parts, ok := payload["content"].([]any); ok {
				content = parts
			} else if pycompat.Truthy(payload["content"]) {
				content = toolResultText(entry.Extra["data"], payload["content"])
			} else {
				content = ""
			}
		} else if answer, ok := payload["answer"].(string); ok && strings.TrimSpace(answer) != "" {
			content = answer
		} else {
			content = orderedAnswerContent(entry.Extra["data"])
		}
		if stamp := answerOrToolEntryTimestamp(entry); stamp != "" {
			content = prependHeaderToContent(content, stamp)
		}
		var message map[string]any
		for i := len(result) - 1; i >= 0; i-- {
			previous := result[i].(map[string]any)
			if previous["role"] == "tool" && previous["tool_call_id"] == id {
				message = make(map[string]any, len(previous)+2)
				for key, value := range previous {
					message[key] = value
				}
				result[i] = message
				break
			}
		}
		if message == nil {
			message = map[string]any{"role": "tool", "tool_call_id": id}
			result = append(result, message)
		}
		message["content"] = content
		if entry.ID != "" {
			message["_entry_id"] = entry.ID
		}
		annotateImageParts(message)
	}
	return result
}

func toolResultText(raw json.RawMessage, fallback any) string {
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil {
		return pycompat.Str(fallback)
	}
	var content string
	if rawContent := fields["content"]; len(rawContent) > 0 && rawContent[0] == '"' {
		if json.Unmarshal(rawContent, &content) == nil {
			return content
		}
	}
	result, err := pycompat.ReprOrdered(fields["content"])
	if err != nil {
		return pycompat.Str(fallback)
	}
	return result
}

func orderedAnswerContent(raw json.RawMessage) string {
	result, err := pycompat.DumpsOrdered(raw, "tool_call_id")
	if err != nil {
		return "{}"
	}
	return result
}

func contentText(content any) string {
	if value, ok := content.(string); ok {
		return value
	}
	if parts, ok := content.([]any); ok {
		var result strings.Builder
		for _, value := range parts {
			part, _ := value.(map[string]any)
			if part["type"] == "text" {
				result.WriteString(pycompat.Str(part["text"]))
			}
		}
		return result.String()
	}
	return pycompat.Str(content)
}

func prefixDeprecated(content any) any {
	if value, ok := content.(string); ok {
		return deprecatedPrefix + value
	}
	if parts, ok := content.([]any); ok {
		result := make([]any, 0, len(parts)+1)
		prefixed := false
		for _, value := range parts {
			part, ok := value.(map[string]any)
			if ok && !prefixed && part["type"] == "text" {
				if text, ok := part["text"].(string); ok {
					copy := make(map[string]any, len(part))
					for key, item := range part {
						copy[key] = item
					}
					copy["text"] = deprecatedPrefix + text
					value = copy
					prefixed = true
				}
			}
			result = append(result, value)
		}
		if !prefixed {
			result = append([]any{map[string]any{"type": "text", "text": strings.TrimSpace(deprecatedPrefix)}}, result...)
		}
		return result
	}
	return deprecatedPrefix + pycompat.Str(content)
}

func annotateImageParts(message map[string]any) {
	delete(message, "_image_part_indices")
	parts, ok := message["content"].([]any)
	if !ok {
		return
	}
	indices := []int{}
	for i, value := range parts {
		part, _ := value.(map[string]any)
		if part["type"] == "image" || part["type"] == "image_url" {
			indices = append(indices, i)
		}
	}
	if len(indices) > 0 {
		message["_image_part_indices"] = indices
	}
}

func repairToolSequences(messages []any) []any {
	messages = llm.ResolvePendingResults(messages)
	result := make([]any, 0, len(messages))
	for i := 0; i < len(messages); i++ {
		message := messages[i].(map[string]any)
		if message["role"] == "assistant" && pycompat.Truthy(message["tool_calls"]) {
			result = append(result, message)
			var ids []string
			switch calls := message["tool_calls"].(type) {
			case []llm.ToolCall:
				for _, call := range calls {
					if call.ID != "" {
						ids = append(ids, call.ID)
					}
				}
			case []any:
				for _, value := range calls {
					call, _ := value.(map[string]any)
					if id, ok := call["id"].(string); ok && id != "" {
						ids = append(ids, id)
					}
				}
			}
			satisfied := map[string]bool{}
			replayAttempts := map[string]int{}
			for i+1 < len(messages) {
				following := messages[i+1].(map[string]any)
				if following["role"] != "tool" {
					break
				}
				i++
				id, _ := following["tool_call_id"].(string)
				for _, expected := range ids {
					if id == expected {
						position := len(result)
						if previous, exists := replayAttempts[id]; exists {
							position = previous
							result[previous] = following
							delete(replayAttempts, id)
						} else {
							result = append(result, following)
						}
						if following["replay_attempt"] == true {
							replayAttempts[id] = position
							delete(following, "replay_attempt")
						}
						satisfied[id] = true
						break
					}
				}
			}
			for _, id := range ids {
				if !satisfied[id] {
					result = append(result, map[string]any{"role": "tool", "tool_call_id": id, "content": interruptedToolContent})
				}
			}
			continue
		}
		if message["role"] != "tool" {
			result = append(result, message)
		}
	}
	return result
}
