package sessions

import (
	"encoding/json"
	"maps"
	"slices"
	"strings"
)

type ReplySummary struct {
	Text string `json:"text"`
	At   string `json:"at"`
}

// LatestReplyAt summarizes assistant text on the current branch, materializing
// only candidate assistant entries that store their text outside the journal.
func LatestReplyAt(workspace, sessionID string, history History, limit int) (*ReplySummary, error) {
	for _, entry := range slices.Backward(history.ActiveBranchEntries()) {
		if entry.Kind != "message" {
			continue
		}
		var message struct {
			Role    string `json:"role"`
			Content any    `json:"content"`
		}
		if json.Unmarshal(entry.Message, &message) != nil || message.Role != "assistant" {
			continue
		}
		if content, ok := message.Content.(string); ok && strings.HasPrefix(content, fileRefPrefix) {
			// RootMetadata may share a cached entry's raw fields with other readers.
			entry.rawKnown = maps.Clone(entry.rawKnown)
			selected := []Entry{entry}
			if err := MaterializeRootEntriesAt(workspace, sessionID, selected); err != nil {
				return nil, err
			}
			if err := json.Unmarshal(selected[0].Message, &message); err != nil {
				return nil, err
			}
		}
		text := strings.TrimSpace(stripSystemReminders(extractSearchText(message.Content)))
		if text != "" && !strings.HasPrefix(text, fileRefPrefix) {
			return &ReplySummary{Text: truncateSearchRunes(text, limit), At: entry.Timestamp}, nil
		}
	}
	return nil, nil
}
