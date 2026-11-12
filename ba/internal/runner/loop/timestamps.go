package loop

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

type legacyInputTime struct {
	receivedAt string
	timeZone   string
}

var (
	leadingTimestampPattern   = regexp.MustCompile(`^\[[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:Z|[+-][0-9]{2}:[0-9]{2})\]`)
	fixedOffsetPattern        = regexp.MustCompile(`^([+-])([0-9]{2}):?([0-9]{2})$`)
	legacyInputTimeHumanRegex = regexp.MustCompile(`当前输入时间[：:]\s*([0-9]{4}-[0-9]{2}-[0-9]{2})[ T]([0-9]{2}:[0-9]{2}:[0-9]{2})\s+([A-Za-z0-9_./+-]+)\s+\(UTC([+-][0-9]{2}:[0-9]{2})\)`)
)

const legacyAttachmentDataMarker = "\n\n附加数据与文件：\n"

func collectLegacyInputTimes(entries []sessions.Entry) map[string]legacyInputTime {
	var result map[string]legacyInputTime
	for _, entry := range entries {
		if entry.Kind != "context" {
			continue
		}
		var source struct {
			Kind string `json:"kind"`
			Key  string `json:"key"`
			Data struct {
				RequestID string `json:"input_request_id"`
			} `json:"data"`
		}
		if json.Unmarshal(entry.Extra["source"], &source) != nil || source.Kind != "application-text" || source.Key != "pa:input-time" || source.Data.RequestID == "" {
			continue
		}
		var data struct {
			FullContent string `json:"full_content"`
		}
		_ = json.Unmarshal(entry.Extra["data"], &data)
		text := data.FullContent
		if text == "" {
			var msg struct {
				Content string `json:"content"`
			}
			_ = json.Unmarshal(entry.Message, &msg)
			text = msg.Content
		}
		if parsed, ok := parseLegacyInputTimeFromText(text); ok {
			if result == nil {
				result = map[string]legacyInputTime{}
			}
			result[source.Data.RequestID] = parsed
		}
	}
	return result
}

func parseLegacyInputTimeFromText(text string) (legacyInputTime, bool) {
	if idx := strings.LastIndex(text, legacyAttachmentDataMarker); idx >= 0 {
		rawJSON := strings.TrimSpace(text[idx+len(legacyAttachmentDataMarker):])
		if end := strings.Index(rawJSON, "\n</"); end >= 0 {
			rawJSON = strings.TrimSpace(rawJSON[:end])
		}
		var wrapper struct {
			Data struct {
				ReceivedAt string `json:"receivedAt"`
				TimeZone   string `json:"timeZone"`
			} `json:"data"`
		}
		if json.Unmarshal([]byte(rawJSON), &wrapper) == nil && wrapper.Data.ReceivedAt != "" {
			return legacyInputTime{receivedAt: wrapper.Data.ReceivedAt, timeZone: wrapper.Data.TimeZone}, true
		}
	}
	if match := legacyInputTimeHumanRegex.FindStringSubmatch(text); len(match) == 5 {
		return legacyInputTime{
			receivedAt: match[1] + "T" + match[2] + match[4],
			timeZone:   match[3],
		}, true
	}
	return legacyInputTime{}, false
}

func extractAttachmentInputTime(rawAttachments any) (legacyInputTime, bool) {
	var encoded []byte
	switch typed := rawAttachments.(type) {
	case json.RawMessage:
		encoded = typed
	case []any, []map[string]any:
		encoded, _ = json.Marshal(typed)
	default:
		return legacyInputTime{}, false
	}
	var items []struct {
		ID      string `json:"id"`
		Content string `json:"content"`
		Data    struct {
			ReceivedAt string `json:"receivedAt"`
			TimeZone   string `json:"timeZone"`
		} `json:"data"`
	}
	if json.Unmarshal(encoded, &items) != nil {
		return legacyInputTime{}, false
	}
	for _, item := range items {
		if item.ID != "pa:input-time" {
			continue
		}
		if item.Data.ReceivedAt != "" {
			return legacyInputTime{receivedAt: item.Data.ReceivedAt, timeZone: item.Data.TimeZone}, true
		}
		if parsed, ok := parseLegacyInputTimeFromText(item.Content); ok {
			return parsed, true
		}
	}
	return legacyInputTime{}, false
}

func parseISO8601(raw string) (time.Time, bool, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return time.Time{}, false, false
	}
	hasExplicitOffset := strings.HasSuffix(trimmed, "Z") || strings.HasSuffix(trimmed, "z")
	if !hasExplicitOffset && len(trimmed) > 10 {
		tail := trimmed[10:]
		hasExplicitOffset = strings.ContainsAny(tail, "+-")
	}
	normalized := trimmed
	if strings.HasSuffix(normalized, "z") {
		normalized = normalized[:len(normalized)-1] + "Z"
	}
	for _, layout := range []string{
		time.RFC3339Nano,
		time.RFC3339,
		"2006-01-02T15:04:05.999999999-0700",
		"2006-01-02T15:04:05-0700",
		"2006-01-02 15:04:05.999999999-07:00",
		"2006-01-02 15:04:05-07:00",
		"2006-01-02T15:04:05.999999999",
		"2006-01-02T15:04:05",
		"2006-01-02 15:04:05.999999999",
		"2006-01-02 15:04:05",
	} {
		if parsed, err := time.Parse(layout, normalized); err == nil {
			if !hasExplicitOffset {
				parsed = parsed.UTC()
			}
			return parsed, hasExplicitOffset && !strings.HasSuffix(normalized, "Z"), true
		}
	}
	return time.Time{}, false, false
}

func resolveLocation(tz string) (*time.Location, bool) {
	trimmed := strings.TrimSpace(tz)
	if trimmed == "" {
		return nil, false
	}
	if trimmed == "UTC" || trimmed == "Etc/UTC" || trimmed == "Z" {
		return time.UTC, true
	}
	if match := fixedOffsetPattern.FindStringSubmatch(trimmed); len(match) == 4 {
		hours, _ := strconv.Atoi(match[2])
		minutes, _ := strconv.Atoi(match[3])
		if hours <= 23 && minutes <= 59 {
			seconds := hours*3600 + minutes*60
			if match[1] == "-" {
				seconds = -seconds
			}
			return time.FixedZone(fmt.Sprintf("%s%02d:%02d", match[1], hours, minutes), seconds), true
		}
	}
	if loc, err := time.LoadLocation(trimmed); err == nil {
		return loc, true
	}
	return nil, false
}

// formatFrozenTimestamp produces canonical [YYYY-MM-DDTHH:MM:SS±HH:MM] matching Python isoformat(timespec="seconds").
func formatFrozenTimestamp(rawTimestamp, timeZone string) string {
	parsed, hasNonUTCOffset, ok := parseISO8601(rawTimestamp)
	if !ok {
		return ""
	}
	if loc, found := resolveLocation(timeZone); found {
		parsed = parsed.In(loc)
	} else if !hasNonUTCOffset {
		parsed = parsed.UTC()
	}
	return "[" + parsed.Truncate(time.Second).Format("2006-01-02T15:04:05-07:00") + "]"
}

func extraString(extra map[string]json.RawMessage, key string) string {
	var value string
	_ = json.Unmarshal(extra[key], &value)
	return value
}

func isSyntheticSystemUserText(text string) bool {
	trimmed := strings.TrimSpace(text)
	for _, prefix := range []string{
		"<system-reminder>",
		"<system-notification>",
		"<compaction-summary>",
		"<compaction_summary",
		"<planning-summary>",
	} {
		if strings.HasPrefix(trimmed, prefix) {
			return true
		}
	}
	return false
}

func userMessageHeader(entry sessions.Entry, rawMessage map[string]any, legacy map[string]legacyInputTime) string {
	if entry.Kind != "message" {
		return ""
	}
	if startReason, _ := rawMessage["_start_reason"].(string); startReason == "background-completion" {
		return ""
	}
	if isSyntheticSystemUserText(contentText(rawMessage["content"])) {
		return ""
	}
	receivedAt := extraString(entry.Extra, "received_at")
	timeZone := extraString(entry.Extra, "time_zone")
	if receivedAt == "" {
		if fromAttachment, ok := extractAttachmentInputTime(rawMessage["context_attachments"]); ok {
			receivedAt, timeZone = fromAttachment.receivedAt, fromAttachment.timeZone
		}
	}
	if receivedAt == "" && len(legacy) > 0 {
		for _, id := range []string{extraString(entry.Extra, "client_request_id"), extraString(entry.Extra, "command_id")} {
			if id != "" {
				if found, ok := legacy[id]; ok {
					receivedAt, timeZone = found.receivedAt, found.timeZone
					break
				}
			}
		}
	}
	if receivedAt == "" {
		// Legacy entries without frozen input time fall back to UTC entry.Timestamp without applying newer timezones.
		receivedAt = entry.Timestamp
		timeZone = ""
	}
	stamp := formatFrozenTimestamp(receivedAt, timeZone)
	inputKind := extraString(entry.Extra, "input_kind")
	if inputKind == "" {
		if startReason, _ := rawMessage["_start_reason"].(string); startReason == "pack-event" {
			inputKind = "external_event"
		}
	}
	var label string
	switch inputKind {
	case "external_event":
		label = "[外部事件触发]"
	case "system":
		label = "[系统触发]"
	}
	switch {
	case stamp != "" && label != "":
		return stamp + " " + label
	case stamp != "":
		return stamp
	case label != "":
		return label
	default:
		return ""
	}
}

func prependHeaderToContent(content any, header string) any {
	if header == "" {
		return content
	}
	switch typed := content.(type) {
	case string:
		if leadingTimestampPattern.MatchString(strings.TrimSpace(typed)) {
			return typed
		}
		if typed == "" {
			return header
		}
		return header + "\n" + typed
	case []any:
		if len(typed) > 0 {
			if first, ok := typed[0].(map[string]any); ok && first["type"] == "text" {
				if firstText, _ := first["text"].(string); leadingTimestampPattern.MatchString(strings.TrimSpace(firstText)) {
					return typed
				}
			}
		}
		parts := make([]any, 0, len(typed)+1)
		parts = append(parts, map[string]any{"type": "text", "text": header})
		parts = append(parts, typed...)
		return parts
	default:
		return content
	}
}

func answerOrToolEntryTimestamp(entry sessions.Entry, legacy map[string]legacyInputTime) string {
	receivedAt := extraString(entry.Extra, "received_at")
	if entry.Kind == "ask_user_answer" || receivedAt != "" {
		timeZone := extraString(entry.Extra, "time_zone")
		if receivedAt == "" && len(legacy) > 0 {
			for _, id := range []string{extraString(entry.Extra, "client_request_id"), extraString(entry.Extra, "command_id")} {
				if id != "" {
					if found, ok := legacy[id]; ok {
						receivedAt, timeZone = found.receivedAt, found.timeZone
						break
					}
				}
			}
		}
		if receivedAt != "" {
			return formatFrozenTimestamp(receivedAt, timeZone)
		}
	}
	return formatFrozenTimestamp(entry.Timestamp, "")
}

func applyEntryMessageTimestamp(entry sessions.Entry, rawMessage, message map[string]any, legacy map[string]legacyInputTime) {
	switch message["role"] {
	case "user":
		if header := userMessageHeader(entry, rawMessage, legacy); header != "" {
			message["content"] = prependHeaderToContent(message["content"], header)
		}
		annotateImageParts(message)
	case "tool":
		if stamp := answerOrToolEntryTimestamp(entry, legacy); stamp != "" {
			message["content"] = prependHeaderToContent(message["content"], stamp)
		}
		annotateImageParts(message)
	}
}

func entryModelMessage(entry sessions.Entry) (map[string]any, bool) {
	var rawMessage map[string]any
	if json.Unmarshal(entry.Message, &rawMessage) != nil || rawMessage == nil {
		return nil, false
	}
	message := modelMessage(rawMessage)
	if entry.Kind == "context" {
		message["_context"] = true
	}
	if entry.ID != "" {
		message["_entry_id"] = entry.ID
	}
	applyEntryMessageTimestamp(entry, rawMessage, message, nil)
	return message, true
}
