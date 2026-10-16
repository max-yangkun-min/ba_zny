package llm

// ResolvePendingResults places a late result at its original tool-call boundary.
// The durable transcript retains arrival order; providers receive paired calls.
func ResolvePendingResults(messages []any) []any {
	pending := map[string]int{}
	replacements := map[int]any{}
	removed := map[int]bool{}
	for i, raw := range messages {
		m, ok := raw.(map[string]any)
		if !ok || m["role"] != "tool" {
			continue
		}
		id, _ := m["tool_call_id"].(string)
		if m["_tool_pending"] == true {
			pending[id] = i
			continue
		}
		if original, ok := pending[id]; ok {
			replacements[original] = raw
			removed[i] = true
		}
	}
	if len(replacements) == 0 {
		return messages
	}
	result := make([]any, 0, len(messages))
	for i, raw := range messages {
		if removed[i] {
			continue
		}
		if replacement, ok := replacements[i]; ok {
			raw = replacement
		}
		result = append(result, raw)
	}
	return result
}
