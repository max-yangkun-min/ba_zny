package serverapi

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata"
)

var (
	xmlTextReplacer = strings.NewReplacer(
		"&", "&amp;",
		"<", "&lt;",
		">", "&gt;",
	)
	xmlAttrReplacer = strings.NewReplacer(
		"&", "&amp;",
		"<", "&lt;",
		">", "&gt;",
		`"`, "&quot;",
		"'", "&#39;",
		"\n", "&#10;",
		"\r", "&#13;",
		"\t", "&#9;",
	)
)

func escapeXMLText(s string) string {
	return xmlTextReplacer.Replace(s)
}

func escapeXMLAttr(s string) string {
	return xmlAttrReplacer.Replace(s)
}

// ApplicationAttachmentAtoms is shared by initial inputs and steer inputs.
func ApplicationAttachmentAtoms(input json.RawMessage) []Atom {
	atoms := textAttachmentAtoms(input)
	if atom := attachmentAtom(input); atom.Status == "present" {
		atoms = append(atoms, atom)
	}
	return atoms
}

type rawMessageAttachment struct {
	ID           string          `json:"id"`
	Label        string          `json:"label"`
	Content      string          `json:"content"`
	UpdateFormat string          `json:"update_format"`
	Action       string          `json:"action"`
	Data         json.RawMessage `json:"data"`
	Files        json.RawMessage `json:"files"`
}

func attachmentAtom(input json.RawMessage) Atom {
	atom := Atom{Name: "application_attachments", Order: 57, Status: "absent", UpdateFormat: "snapshot", InjectionPolicy: "once"}
	var value struct {
		RequestID   string            `json:"client_request_id"`
		CommandID   string            `json:"command_id"`
		ReceivedAt  string            `json:"received_at"`
		TimeZone    string            `json:"time_zone"`
		Attachments []json.RawMessage `json:"context_attachments"`
	}
	if json.Unmarshal(input, &value) != nil || len(value.Attachments) == 0 {
		return atom
	}
	scopedRaw := make([]json.RawMessage, 0, len(value.Attachments))
	scopedItems := make([]rawMessageAttachment, 0, len(value.Attachments))
	for _, item := range value.Attachments {
		var a rawMessageAttachment
		if json.Unmarshal(item, &a) != nil {
			continue
		}
		if a.UpdateFormat == "" && a.Action != "remove" {
			scopedRaw = append(scopedRaw, item)
			scopedItems = append(scopedItems, a)
		}
	}
	if len(scopedItems) == 0 {
		return atom
	}
	encoded, err := json.Marshal(scopedRaw)
	if err != nil {
		return atom
	}
	digest := sha256.Sum256(encoded)
	version := hex.EncodeToString(digest[:])
	key := value.RequestID
	if key == "" {
		key = value.CommandID
	}
	if key == "" {
		key = version
	}
	loc := attachmentLocation(value.TimeZone, value.ReceivedAt)
	blocks := make([]string, 0, len(scopedItems))
	allExternalEvents := true
	for _, item := range scopedItems {
		rendered, isExternalEvent := renderMessageAttachment(item, loc)
		if rendered == "" {
			continue
		}
		if !isExternalEvent {
			allExternalEvents = false
		}
		blocks = append(blocks, rendered)
	}
	if len(blocks) == 0 {
		return atom
	}
	title := "附加资料"
	if allExternalEvents {
		title = "外部事件"
	}
	atom.Name += ":" + key
	atom.Status = "present"
	atom.Value = &ContextValue{
		Content: strings.Join(blocks, "\n\n"),
		Source:  map[string]any{"kind": "application-attachments", "key": key, "form": "snapshot", "version": version, "scope": "message"},
		Display: map[string]any{"title": title},
	}
	return atom
}

func attachmentLocation(tzName, receivedAt string) *time.Location {
	if trimmed := strings.TrimSpace(tzName); trimmed != "" {
		if loc, err := time.LoadLocation(trimmed); err == nil {
			return loc
		}
	}
	if parsed, ok := parseAttachmentTime(receivedAt); ok {
		return parsed.Location()
	}
	return time.UTC
}

func parseAttachmentTime(raw string) (time.Time, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339} {
		if t, err := time.Parse(layout, trimmed); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

func renderMessageAttachment(item rawMessageAttachment, loc *time.Location) (string, bool) {
	if events, extraData, ok := extractExternalEvents(item); ok {
		var rendered []string
		note := strings.TrimSpace(item.Content)
		if note != "" && !strings.HasPrefix(note, "[外部事件推送]") {
			rendered = append(rendered, "<external_event_note>"+escapeXMLText(note)+"</external_event_note>")
		}
		for _, ev := range events {
			rendered = append(rendered, renderExternalEventBlock(ev, loc))
		}
		if extraData != "" {
			rendered = append(rendered, "<external_event_meta>"+escapeXMLText(extraData)+"</external_event_meta>")
		}
		return strings.Join(rendered, "\n"), true
	}
	var attrs []string
	if strings.TrimSpace(item.ID) != "" {
		attrs = append(attrs, fmt.Sprintf(`id="%s"`, escapeXMLAttr(item.ID)))
	}
	if strings.TrimSpace(item.Label) != "" {
		attrs = append(attrs, fmt.Sprintf(`label="%s"`, escapeXMLAttr(item.Label)))
	}
	openTag := "<external_context>"
	if len(attrs) > 0 {
		openTag = "<external_context " + strings.Join(attrs, " ") + ">"
	}
	var bodyParts []string
	if item.Content != "" {
		bodyParts = append(bodyParts, escapeXMLText(item.Content))
	}
	if compact := compactJSONString(item.Data); compact != "" {
		bodyParts = append(bodyParts, "<data>"+escapeXMLText(compact)+"</data>")
	}
	if compact := compactJSONString(item.Files); compact != "" {
		bodyParts = append(bodyParts, "<files>"+escapeXMLText(compact)+"</files>")
	}
	if len(bodyParts) == 0 {
		return openTag + "</external_context>", false
	}
	return openTag + "\n" + strings.Join(bodyParts, "\n") + "\n</external_context>", false
}

func extractExternalEvents(item rawMessageAttachment) ([]map[string]any, string, bool) {
	if len(bytes.TrimSpace(item.Data)) == 0 || string(bytes.TrimSpace(item.Data)) == "null" {
		return nil, "", false
	}
	var obj map[string]any
	if json.Unmarshal(item.Data, &obj) != nil || len(obj) == 0 {
		return nil, "", false
	}
	if rawEvents, exists := obj["events"]; exists {
		slice, ok := rawEvents.([]any)
		if !ok || len(slice) == 0 {
			return nil, "", false
		}
		events := make([]map[string]any, 0, len(slice))
		for _, entry := range slice {
			ev, ok := entry.(map[string]any)
			if !ok {
				return nil, "", false
			}
			events = append(events, ev)
		}
		rest := make(map[string]any, len(obj))
		for k, v := range obj {
			if k != "events" {
				rest[k] = v
			}
		}
		var extra string
		if len(rest) > 0 {
			if raw, err := json.Marshal(rest); err == nil {
				extra = string(raw)
			}
		}
		return events, extra, true
	}
	if strField(obj, "kind") == "external_event" || item.ID == "external-event" || item.ID == "external-events" {
		return []map[string]any{obj}, "", true
	}
	return nil, "", false
}

func renderExternalEventBlock(ev map[string]any, loc *time.Location) string {
	var attrs []string
	addAttr := func(name, val string) {
		if strings.TrimSpace(val) != "" {
			attrs = append(attrs, fmt.Sprintf(`%s="%s"`, name, escapeXMLAttr(val)))
		}
	}

	id := firstNonEmpty(strField(ev, "messageId"), strField(ev, "message_id"), strField(ev, "id"), strField(ev, "eventUid"), strField(ev, "event_uid"))
	eventUID := firstNonEmpty(strField(ev, "eventUid"), strField(ev, "event_uid"))
	source := firstNonEmpty(strField(ev, "source"), strField(ev, "platform"))
	platform := strField(ev, "platform")

	addAttr("id", id)
	if eventUID != "" && eventUID != id {
		addAttr("event_uid", eventUID)
	}
	addAttr("source", source)
	if platform != "" && platform != source {
		addAttr("platform", platform)
	}
	addAttr("type", strField(ev, "type"))
	addAttr("origin", strField(ev, "origin"))
	addAttr("account_id", firstNonEmpty(strField(ev, "accountId"), strField(ev, "account_id")))
	addAttr("chat_type", firstNonEmpty(strField(ev, "chatType"), strField(ev, "chat_type")))
	addAttr("chat_id", firstNonEmpty(strField(ev, "chatId"), strField(ev, "chat_id")))
	addAttr("chat_name", firstNonEmpty(strField(ev, "chatName"), strField(ev, "chat_name")))

	senderName := firstNonEmpty(strField(ev, "senderName"), strField(ev, "sender_name"))
	senderID := firstNonEmpty(strField(ev, "senderId"), strField(ev, "sender_id"))
	sender := strField(ev, "sender")
	switch {
	case sender != "":
		addAttr("sender", sender)
	case senderName != "" && senderID != "":
		addAttr("sender", senderName+" ("+senderID+")")
	case senderName != "":
		addAttr("sender", senderName)
	case senderID != "":
		addAttr("sender", senderID)
	}

	if val, ok := boolField(ev, "mentionsMe", "mentions_me"); ok {
		addAttr("mentions_me", strconv.FormatBool(val))
	}
	if val, ok := boolField(ev, "mentionsBot", "mentions_bot"); ok {
		addAttr("mentions_bot", strconv.FormatBool(val))
	}
	addAttr("occurred_at", eventTimeString(ev, loc, "occurredAt", "occurred_at", "occurredAtMs", "occurred_at_ms"))
	addAttr("received_at", eventTimeString(ev, loc, "receivedAt", "received_at", "observedAtMs", "observed_at_ms"))
	addAttr("connection_id", firstNonEmpty(strField(ev, "connectionId"), strField(ev, "connection_id")))
	addAttr("app_id", firstNonEmpty(strField(ev, "appId"), strField(ev, "app_id")))
	addAttr("subscription_id", firstNonEmpty(strField(ev, "subscriptionId"), strField(ev, "subscription_id")))
	addAttr("thread_id", firstNonEmpty(strField(ev, "threadId"), strField(ev, "thread_id")))
	addAttr("reply_to_message_id", firstNonEmpty(strField(ev, "replyToMessageId"), strField(ev, "reply_to_message_id")))
	addAttr("root_message_id", firstNonEmpty(strField(ev, "rootMessageId"), strField(ev, "root_message_id")))
	addAttr("reference_scope_status", firstNonEmpty(strField(ev, "referenceScopeStatus"), strField(ev, "reference_scope_status")))

	openTag := "<external_event>"
	if len(attrs) > 0 {
		openTag = "<external_event " + strings.Join(attrs, " ") + ">"
	}

	var bodyParts []string
	if content := strField(ev, "content"); content != "" {
		bodyParts = append(bodyParts, escapeXMLText(content))
	}
	if scopeJSON := marshalSubfield(ev, "referenceScope", "reference_scope"); scopeJSON != "" {
		bodyParts = append(bodyParts, "<reference_scope>"+escapeXMLText(scopeJSON)+"</reference_scope>")
	}
	if mailJSON := marshalSubfield(ev, "mailReferences", "mail_references"); mailJSON != "" {
		bodyParts = append(bodyParts, "<mail_references>"+escapeXMLText(mailJSON)+"</mail_references>")
	}
	if len(bodyParts) == 0 {
		return openTag + "</external_event>"
	}
	return openTag + "\n" + strings.Join(bodyParts, "\n") + "\n</external_event>"
}

func strField(m map[string]any, key string) string {
	v, ok := m[key]
	if !ok || v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}

func boolField(m map[string]any, keys ...string) (bool, bool) {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			if b, ok := v.(bool); ok {
				return b, true
			}
		}
	}
	return false, false
}

func eventTimeString(m map[string]any, loc *time.Location, isoKey1, isoKey2, msKey1, msKey2 string) string {
	if s := firstNonEmpty(strField(m, isoKey1), strField(m, isoKey2)); s != "" {
		if parsed, ok := parseAttachmentTime(s); ok {
			if loc != nil {
				parsed = parsed.In(loc)
			}
			return parsed.Format("2006-01-02T15:04:05-07:00")
		}
		return s
	}
	for _, k := range []string{msKey1, msKey2} {
		if ms, ok := int64Field(m, k); ok && ms > 0 {
			t := time.UnixMilli(ms)
			if loc != nil {
				t = t.In(loc)
			} else {
				t = t.UTC()
			}
			return t.Format("2006-01-02T15:04:05-07:00")
		}
	}
	return ""
}

func int64Field(m map[string]any, key string) (int64, bool) {
	v, ok := m[key]
	if !ok || v == nil {
		return 0, false
	}
	switch n := v.(type) {
	case float64:
		return int64(n), true
	case int64:
		return n, true
	case int:
		return int64(n), true
	case json.Number:
		parsed, err := n.Int64()
		return parsed, err == nil
	}
	return 0, false
}

func marshalJSONNoEscapeHTML(v any) (string, bool) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return "", false
	}
	trimmed := strings.TrimSpace(buf.String())
	if trimmed == "" || trimmed == "null" || trimmed == "{}" || trimmed == "[]" {
		return "", false
	}
	return trimmed, true
}

func marshalSubfield(m map[string]any, keys ...string) string {
	for _, k := range keys {
		v, ok := m[k]
		if !ok || v == nil {
			continue
		}
		if s, ok := marshalJSONNoEscapeHTML(v); ok {
			return s
		}
	}
	return ""
}

func compactJSONString(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || string(trimmed) == "null" {
		return ""
	}
	var decoded any
	if err := json.Unmarshal(trimmed, &decoded); err == nil {
		if s, ok := marshalJSONNoEscapeHTML(decoded); ok {
			return s
		}
		return ""
	}
	return string(trimmed)
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

// Each application-owned text source participates in normal session projection.
// Full snapshots are supplied on each turn; Project computes the model delta.
func textAttachmentAtoms(input json.RawMessage) []Atom {
	var value struct {
		RequestID   string                 `json:"client_request_id"`
		CommandID   string                 `json:"command_id"`
		Attachments []rawMessageAttachment `json:"context_attachments"`
	}
	if json.Unmarshal(input, &value) != nil {
		return nil
	}
	if value.RequestID == "" {
		value.RequestID = value.CommandID
	}
	var atoms []Atom
	for _, a := range value.Attachments {
		if a.Action != "remove" && a.UpdateFormat != "snapshot" && a.UpdateFormat != "diff" {
			continue
		}
		content := a.Content
		// Project all accepted fields, including structured data and file references.
		if len(a.Data) > 0 || len(a.Files) > 0 {
			extra, _ := json.Marshal(struct {
				Data  json.RawMessage `json:"data,omitempty"`
				Files json.RawMessage `json:"files,omitempty"`
			}{a.Data, a.Files})
			content += "\n\n附加数据与文件：\n" + string(extra)
		}
		status := "present"
		if a.Action == "remove" {
			status = "absent"
		}
		atoms = append(atoms, Atom{Name: "application-text:" + a.ID, Order: 57, Status: status, UpdateFormat: a.UpdateFormat, InjectionPolicy: "refresh", Value: &ContextValue{Content: content, Source: map[string]any{"kind": "application-text", "key": a.ID, "form": "snapshot", "version": 1, "data": map[string]any{"input_request_id": value.RequestID, "restore": a.Action == "restore"}}, Display: map[string]any{"title": a.Label}}})
	}
	return atoms
}
