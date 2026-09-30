package sessions

import (
	"encoding/json"
	"strings"
)

// LatestRootExchangeIDs matches Python _latest_root_exchange_ids. Internal
// background inputs do not replace a real user's exchange.
func LatestRootExchangeIDs(entries []Entry) (user, assistant string) {
	for _, entry := range entries {
		if entry.Kind != "message" || (entry.LoopName != "" && entry.LoopName != "root") {
			continue
		}
		var message struct {
			Role    string
			Content json.RawMessage
		}
		_ = json.Unmarshal(entry.Message, &message)
		if message.Role == "user" && !internalExchangeInput(message.Content) {
			user, assistant = entry.ID, ""
		} else if message.Role == "assistant" {
			assistant = entry.ID
		}
	}
	return
}

func internalExchangeInput(content json.RawMessage) bool {
	var text string
	if json.Unmarshal(content, &text) != nil {
		var parts []struct{ Type, Text string }
		if json.Unmarshal(content, &parts) != nil {
			return false
		}
		var texts []string
		for _, part := range parts {
			if part.Type == "text" && strings.TrimSpace(part.Text) != "" {
				texts = append(texts, strings.TrimSpace(part.Text))
			}
		}
		text = strings.Join(texts, "\n")
	}
	text = strings.ToLower(strings.TrimSpace(text))
	for _, tag := range []string{"system-reminder", "system-notification"} {
		if strings.HasPrefix(text, "<"+tag+">") && strings.HasSuffix(text, "</"+tag+">") {
			return true
		}
	}
	return false
}
