package llm

// Provider response fields and their priority match OpenAICompat.reasoning_fields.
// reasoning_details remain opaque and are not renamed or reconstructed.
type responseReasoning struct {
	Reasoning        string           `json:"reasoning"`
	ReasoningContent string           `json:"reasoning_content"`
	ReasoningText    string           `json:"reasoning_text"`
	Thinking         string           `json:"thinking"`
	ReasoningDetails []map[string]any `json:"reasoning_details"`
}

func (r responseReasoning) values() []string {
	return []string{r.Reasoning, r.ReasoningContent, r.ReasoningText, r.Thinking}
}

// mergeReasoningDetails follows the existing Python block-index contract.
// Text/signature/encrypted fragments are opaque strings; unknown fields and
// unindexed blocks stay intact rather than being rebuilt from visible text.
func mergeReasoningDetails(current, fragments []map[string]any) []map[string]any {
	merged := make([]map[string]any, 0, len(current)+len(fragments))
	positions := map[any]int{}
	for _, item := range append(append([]map[string]any{}, current...), fragments...) {
		index, indexed := reasoningDetailIndex(item["index"])
		position, exists := positions[index]
		if !indexed || !exists {
			copy := make(map[string]any, len(item))
			for key, value := range item {
				copy[key] = value
			}
			if indexed {
				positions[index] = len(merged)
			}
			merged = append(merged, copy)
			continue
		}
		target := merged[position]
		for key, value := range item {
			previous := target[key]
			before, beforeString := previous.(string)
			next, nextString := value.(string)
			fragment := key == "text" || key == "summary" || key == "data" || key == "signature"
			if fragment && beforeString && nextString && before != "" && next != "" && before != next {
				target[key] = before + next
			} else if value != nil && (previous == nil || (beforeString && before == "")) {
				target[key] = value
			}
		}
	}
	return merged
}

func reasoningDetailIndex(value any) (any, bool) {
	switch index := value.(type) {
	case int:
		return float64(index), true
	case float64:
		return index, index == float64(int64(index))
	default:
		return nil, false
	}
}

func reasoningDetails(value any) []map[string]any {
	switch items := value.(type) {
	case []map[string]any:
		return items
	case []any:
		result := make([]map[string]any, 0, len(items))
		for _, item := range items {
			if detail, ok := item.(map[string]any); ok {
				result = append(result, detail)
			}
		}
		return result
	default:
		return nil
	}
}

func (s *streamAccumulator) appendReasoning(values []string, details []map[string]any) {
	if len(details) > 0 {
		s.message.ReasoningDetails = mergeReasoningDetails(s.message.ReasoningDetails, details)
	}
	for _, value := range values {
		if value != "" {
			s.appendText("thinking", value)
			return
		}
	}
	for _, detail := range details {
		key := ""
		switch detail["type"] {
		case "reasoning.text":
			key = "text"
		case "reasoning.summary":
			key = "summary"
		}
		if value, ok := detail[key].(string); ok {
			s.appendText("thinking", value)
		}
	}
}
