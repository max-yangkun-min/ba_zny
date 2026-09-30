package loop

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
)

const deprecatedPrefix = "[已作废 · whatif 重跑] "
const interruptedToolContent = `{"error": "执行已被中止（用户选择了停止）。"}`

// modelHistory follows ContextBuilder.build_llm_context_entries and
// _entries_to_messages. Keep folding before filtering child records: a
// compaction range can start or end on a child entry.
func modelHistory(entries []sessions.Entry) []any {
	entries = sessions.FilterModelImages(entries)
	deprecated := deprecatedHistoryIDs(entries)
	entries = foldPlanningEntries(entries)
	entries = restoreArchivedResults(entries)
	entries = sessions.FoldCompactionEntries(entries)
	root := make([]sessions.Entry, 0, len(entries))
	for _, entry := range entries {
		if entry.LoopName == "" || entry.LoopName == "root" {
			root = append(root, entry)
		}
	}
	return repairToolSequences(entriesToMessages(root, false, deprecated))
}

// Child context is separate from root context. Python places child Context
// records before the initial user prompt and converts child interaction records
// with include_non_root_synthetic=true.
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

func contextKind(kind string) bool {
	switch kind {
	case "message", "context", "planning_summary", "compaction", "ask_user_answer", "tool_result":
		return true
	}
	return false
}

func foldPlanningEntries(entries []sessions.Entry) []sessions.Entry {
	compressed := map[string]bool{}
	for i, entry := range entries {
		if !sessions.IsPlanningEnter(entry) || entry.ID == "" {
			continue
		}
		exit, summary := false, false
		for _, candidate := range entries[i+1:] {
			if sessions.IsPlanningEnter(candidate) {
				break
			}
			exit = exit || sessions.IsPlanningExit(candidate)
			summary = summary || candidate.Kind == "planning_summary"
		}
		compressed[entry.ID] = exit && summary
	}
	result := make([]sessions.Entry, 0, len(entries))
	inCompressed := false
	for _, entry := range entries {
		switch {
		case sessions.IsPlanningEnter(entry):
			if compressed[entry.ID] {
				inCompressed = true
			}
		case sessions.IsPlanningExit(entry):
			inCompressed = false
		case entry.Kind == "tool_result_archive":
			result = append(result, entry)
		case inCompressed && entry.Kind == "message":
		case contextKind(entry.Kind):
			result = append(result, entry)
		}
	}
	return result
}

func restoreArchivedResults(entries []sessions.Entry) []sessions.Entry {
	byEntry, byCall := map[string]string{}, map[string]string{}
	for _, entry := range entries {
		if entry.Kind != "tool_result_archive" {
			continue
		}
		items, _ := entryData(entry)["archived_tool_calls"].([]any)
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
	result := make([]sessions.Entry, 0, len(entries))
	for _, entry := range entries {
		if entry.Kind == "tool_result_archive" {
			continue
		}
		if len(byEntry)+len(byCall) > 0 {
			var message map[string]any
			if json.Unmarshal(entry.Message, &message) == nil && message["role"] == "tool" {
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
	result := make([]any, 0, len(entries))
	for _, entry := range entries {
		var message map[string]any
		if json.Unmarshal(entry.Message, &message) == nil && message != nil {
			delete(message, "_display_content")
			delete(message, "topic_asset_refs")
			if runtime, ok := message["_runtime_content"]; ok {
				delete(message, "_runtime_content")
				if runtime != nil {
					message["content"] = runtime
				}
			}
			if message["role"] == "assistant" && truthy(message["_error"]) && strings.TrimSpace(contentText(message["content"])) == "" {
				continue
			}
			if entry.Kind == "context" {
				message["_context"] = true
			}
			if entry.ID != "" {
				message["_entry_id"] = entry.ID
				if deprecated[entry.ID] {
					message["content"] = prefixDeprecated(message["content"])
				}
			}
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
			} else if truthy(payload["content"]) {
				content = toolResultText(entry.Extra["data"], payload["content"])
			} else {
				content = ""
			}
		} else if answer, ok := payload["answer"].(string); ok && strings.TrimSpace(answer) != "" {
			content = answer
		} else {
			content = orderedAnswerContent(entry.Extra["data"])
		}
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
		return pythonString(fallback)
	}
	decoder := json.NewDecoder(bytes.NewReader(fields["content"]))
	decoder.UseNumber()
	token, err := decoder.Token()
	if err != nil {
		return pythonString(fallback)
	}
	if value, ok := token.(string); ok {
		return value
	}
	result, err := pythonReprJSON(decoder, token)
	if err != nil {
		return pythonString(fallback)
	}
	return result
}

func pythonReprJSON(decoder *json.Decoder, token json.Token) (string, error) {
	if delim, ok := token.(json.Delim); ok {
		switch delim {
		case '{':
			parts := []string{}
			for decoder.More() {
				key, err := decoder.Token()
				if err != nil {
					return "", err
				}
				valueToken, err := decoder.Token()
				if err != nil {
					return "", err
				}
				value, err := pythonReprJSON(decoder, valueToken)
				if err != nil {
					return "", err
				}
				parts = append(parts, pythonQuote(key.(string))+": "+value)
			}
			_, err := decoder.Token()
			return "{" + strings.Join(parts, ", ") + "}", err
		case '[':
			parts := []string{}
			for decoder.More() {
				token, err := decoder.Token()
				if err != nil {
					return "", err
				}
				value, err := pythonReprJSON(decoder, token)
				if err != nil {
					return "", err
				}
				parts = append(parts, value)
			}
			_, err := decoder.Token()
			return "[" + strings.Join(parts, ", ") + "]", err
		}
	}
	switch value := token.(type) {
	case string:
		return pythonQuote(value), nil
	case json.Number:
		return value.String(), nil
	case bool:
		if value {
			return "True", nil
		}
		return "False", nil
	default:
		return "None", nil
	}
}

func pythonQuote(value string) string {
	quote := "'"
	if strings.Contains(value, "'") && !strings.Contains(value, `"`) {
		quote = `"`
	}
	escaped := strings.NewReplacer("\\", "\\\\", "\n", "\\n", "\r", "\\r", "\t", "\\t", quote, "\\"+quote).Replace(value)
	return quote + escaped + quote
}

// Python json.dumps keeps the insertion order from the persisted data object
// and uses a space after each comma and colon. Preserve both in fallback
// answers, which reach the model as a string rather than a JSON object.
func orderedAnswerContent(raw json.RawMessage) string {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	token, err := decoder.Token()
	if err != nil {
		return "{}"
	}
	result, err := pythonJSON(decoder, token, true)
	if err != nil {
		return "{}"
	}
	return result
}

func pythonJSON(decoder *json.Decoder, token json.Token, top bool) (string, error) {
	if delim, ok := token.(json.Delim); ok {
		switch delim {
		case '{':
			parts := []string{}
			for decoder.More() {
				keyToken, err := decoder.Token()
				if err != nil {
					return "", err
				}
				key := keyToken.(string)
				valueToken, err := decoder.Token()
				if err != nil {
					return "", err
				}
				value, err := pythonJSON(decoder, valueToken, false)
				if err != nil {
					return "", err
				}
				if !top || key != "tool_call_id" {
					parts = append(parts, jsonString(key)+": "+value)
				}
			}
			_, err := decoder.Token()
			return "{" + strings.Join(parts, ", ") + "}", err
		case '[':
			parts := []string{}
			for decoder.More() {
				item, err := decoder.Token()
				if err != nil {
					return "", err
				}
				value, err := pythonJSON(decoder, item, false)
				if err != nil {
					return "", err
				}
				parts = append(parts, value)
			}
			_, err := decoder.Token()
			return "[" + strings.Join(parts, ", ") + "]", err
		}
	}
	switch value := token.(type) {
	case string:
		return jsonString(value), nil
	case json.Number:
		return value.String(), nil
	case bool:
		if value {
			return "true", nil
		}
		return "false", nil
	default:
		return "null", nil
	}
}

func jsonString(value string) string {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(value)
	return strings.TrimSuffix(buffer.String(), "\n")
}

func truthy(value any) bool {
	switch v := value.(type) {
	case nil:
		return false
	case bool:
		return v
	case string:
		return v != ""
	case float64:
		return v != 0
	case []any:
		return len(v) > 0
	case map[string]any:
		return len(v) > 0
	default:
		return true
	}
}

func pythonString(value any) string {
	switch v := value.(type) {
	case string:
		return v
	case bool:
		if v {
			return "True"
		}
		return "False"
	case nil:
		return "None"
	default:
		return fmt.Sprint(v)
	}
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
				result.WriteString(pythonString(part["text"]))
			}
		}
		return result.String()
	}
	return pythonString(content)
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
	return deprecatedPrefix + pythonString(content)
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
	result := make([]any, 0, len(messages))
	for i := 0; i < len(messages); i++ {
		message := messages[i].(map[string]any)
		if message["role"] == "assistant" && truthy(message["tool_calls"]) {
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
			for i+1 < len(messages) {
				following := messages[i+1].(map[string]any)
				if following["role"] != "tool" {
					break
				}
				i++
				id, _ := following["tool_call_id"].(string)
				for _, expected := range ids {
					if id == expected {
						result = append(result, following)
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
