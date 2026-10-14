package sessions

import "encoding/json"

// VisibleContextEntries folds successful compactions into the model-visible
// branch. A compaction record is appended after the latest turn, while its
// summary covers only the closed range ending at summary_range.end_entry_id.
// Keep the newer suffix after the summary rather than discarding the current
// user request merely because it precedes the compaction record in the log.
func VisibleContextEntries(entries []Entry) []Entry {
	visible := make([]Entry, 0, len(entries))
	for _, entry := range entries {
		if entry.Kind != "compaction" || len(entry.Message) == 0 {
			visible = append(visible, entry)
			continue
		}
		var data struct {
			SummaryRange struct {
				EndEntryID string `json:"end_entry_id"`
			} `json:"summary_range"`
		}
		_ = json.Unmarshal(entry.Extra["data"], &data)
		end := -1
		for index := len(visible) - 1; index >= 0; index-- {
			if data.SummaryRange.EndEntryID != "" && visible[index].ID == data.SummaryRange.EndEntryID {
				end = index
				break
			}
		}
		if end < 0 {
			visible = []Entry{entry}
			continue
		}
		// Context immediately before the surviving user request belongs to
		// that request, even when the summary range ends on its context record.
		start := end
		for start >= 0 && visible[start].Kind == "context" {
			start--
		}
		suffix := append([]Entry(nil), visible[end+1:]...)
		visible = append([]Entry{entry}, append(visible[start+1:end+1], suffix...)...)
	}
	// Rehydrated context is durably appended after the compaction record.
	// Present it before the current user request to preserve instruction order.
	if len(visible) > 1 && visible[0].Kind == "compaction" {
		user := -1
		for i := 1; i < len(visible); i++ {
			if visible[i].Kind == "message" && isUserMessage(visible[i]) {
				user = i
				break
			}
		}
		if user >= 0 {
			parent := visible[0].ID
			for i := user + 1; i < len(visible); i++ {
				if visible[i].Kind != "context" || visible[i].ParentID != parent {
					continue
				}
				parent = visible[i].ID
				contextEntry := visible[i]
				copy(visible[user+1:i+1], visible[user:i])
				visible[user] = contextEntry
				user++
			}
		}
	}
	return visible
}

func isUserMessage(entry Entry) bool {
	var message struct {
		Role string `json:"role"`
	}
	return json.Unmarshal(entry.Message, &message) == nil && message.Role == "user"
}

// FoldCompactionEntries follows Python ContextBuilder so model messages and
// Context projection agree on which snapshots need to be rehydrated.
func FoldCompactionEntries(entries []Entry) []Entry {
	last := -1
	for i, entry := range entries {
		if entry.Kind == "compaction" && isFoldingCompaction(compactionData(entry)) {
			last = i
		}
	}
	if last < 0 {
		return entries
	}
	data := compactionData(entries[last])
	summary, _ := data["summary_range"].(map[string]any)
	startID, startOK := summary["start_entry_id"].(string)
	endID, endOK := summary["end_entry_id"].(string)
	if !startOK || !endOK {
		return entries[last:]
	}
	start, end := -1, -1
	for i, entry := range entries {
		if entry.ID == startID {
			start = i
		}
		if entry.ID == endID {
			end = i
		}
	}
	if start < 0 || end < start {
		return entries[last:]
	}
	result := make([]Entry, 0, len(entries))
	for i, entry := range entries {
		if i == start {
			result = append(result, entries[last])
		}
		if i == last {
			continue
		}
		if start <= i && i <= end {
			var source map[string]any
			_ = json.Unmarshal(entry.Extra["source"], &source)
			if entry.Kind == "context" && (data["trigger"] == "forced_retry" && !IsMessageContext(entry) || source["form"] == "diff") {
				result = append(result, entry)
			}
			continue
		}
		result = append(result, entry)
	}
	return result
}

func compactionData(entry Entry) map[string]any {
	var data map[string]any
	_ = json.Unmarshal(entry.Extra["data"], &data)
	return data
}

// isFoldingCompaction reports whether a compaction record replaces history.
// Failed, cancelled and skipped attempts are metadata only and must not become
// a folding boundary, or the conversation before them would be dropped.
func isFoldingCompaction(data map[string]any) bool {
	switch data["status"] {
	case "failed", "interrupted", "skipped":
		return false
	}
	return true
}
