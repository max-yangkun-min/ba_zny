package sessions

import "encoding/json"

// IsMessageContext identifies request data that must be summarized before folding.
func IsMessageContext(entry Entry) bool {
	if entry.Kind != "context" {
		return false
	}
	var source map[string]any
	_ = json.Unmarshal(entry.Extra["source"], &source)
	return source["scope"] == "message" || source["kind"] == "application-attachments"
}

// RuntimeMessage selects the same user body for normal requests and summaries.
// Display content and the durable entry remain unchanged.
func RuntimeMessage(message map[string]any) map[string]any {
	result := make(map[string]any, len(message))
	for key, value := range message {
		result[key] = value
	}
	if runtime := message["_runtime_content"]; runtime != nil {
		result["content"] = runtime
	}
	for _, key := range []string{"_runtime_content", "_display_content", "_evidence", "topic_asset_refs", "refs", "context_attachments"} {
		delete(result, key)
	}
	return result
}

func contextKind(kind string) bool {
	switch kind {
	case "message", "context", "planning_summary", "compaction", "ask_user_answer", "tool_result":
		return true
	}
	return false
}

// FoldPlanningEntries keeps the same completed-plan boundary for requests and compaction.
func FoldPlanningEntries(entries []Entry) []Entry {
	compressed := map[string]bool{}
	for i, entry := range entries {
		if !IsPlanningEnter(entry) || entry.ID == "" {
			continue
		}
		exit, summary := false, false
		for _, candidate := range entries[i+1:] {
			if IsPlanningEnter(candidate) {
				break
			}
			exit = exit || IsPlanningExit(candidate)
			summary = summary || candidate.Kind == "planning_summary"
		}
		compressed[entry.ID] = exit && summary
	}
	result := make([]Entry, 0, len(entries))
	inCompressed := false
	for _, entry := range entries {
		switch {
		case IsPlanningEnter(entry):
			if compressed[entry.ID] {
				inCompressed = true
			}
		case IsPlanningExit(entry):
			inCompressed = false
		case entry.Kind == "tool_result_archive":
			result = append(result, entry)
		case inCompressed && (entry.Kind == "message" || entry.Kind == "compaction"):
		case contextKind(entry.Kind):
			result = append(result, entry)
		}
	}
	return result
}
