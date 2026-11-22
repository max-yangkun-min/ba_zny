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
		if message.Role == "user" && !IsInternalExchangeInput(message.Content) {
			user, assistant = entry.ID, ""
		} else if message.Role == "assistant" {
			assistant = entry.ID
		}
	}
	return
}

// ExchangeInputText reads either string or content-part user input.
func ExchangeInputText(content json.RawMessage) string {
	return exchangeInputText(content, nil)
}

// ExchangePromptText strips composer-provided attachments and context parts.
func ExchangePromptText(content json.RawMessage) string {
	return strings.TrimSpace(exchangeInputText(content, func(text string) string {
		if strings.HasPrefix(text, "[上下文:") {
			return ""
		}
		if attachment := imageAttachmentPaths.FindStringIndex(text); attachment != nil {
			return text[:attachment[0]]
		}
		return text
	}))
}

func exchangeInputText(content json.RawMessage, filter func(string) string) string {
	var text string
	if json.Unmarshal(content, &text) == nil {
		if filter != nil {
			return filter(text)
		}
		return text
	}
	var parts []struct{ Type, Text string }
	if json.Unmarshal(content, &parts) != nil {
		return ""
	}
	var texts []string
	for _, part := range parts {
		if part.Type != "text" {
			continue
		}
		if filter != nil {
			part.Text = filter(part.Text)
		}
		if text := strings.TrimSpace(part.Text); text != "" {
			texts = append(texts, text)
		}
	}
	return strings.Join(texts, "\n")
}

// IsInternalExchangeInput identifies platform inputs rather than a new user request.
func IsInternalExchangeInput(content json.RawMessage) bool {
	text := strings.ToLower(strings.TrimSpace(ExchangeInputText(content)))
	for _, tag := range []string{"system-reminder", "system-notification"} {
		if strings.HasPrefix(text, "<"+tag+">") && strings.HasSuffix(text, "</"+tag+">") {
			return true
		}
	}
	return false
}
