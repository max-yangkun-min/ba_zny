package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"unicode/utf8"
)

type preparedQueueOptions struct {
	Headless         *bool                    `json:"headless"`
	QueueWhenRunning *bool                    `json:"queue_when_running"`
	InputKind        *string                  `json:"input_kind"`
	ReceivedAt       *string                  `json:"received_at"`
	TimeZone         *string                  `json:"time_zone"`
	Mode             *string                  `json:"mode"`
	Model            *string                  `json:"model"`
	Thinking         *bool                    `json:"thinking_override"`
	Reasoning        *string                  `json:"reasoning_level"`
	Attachments      []queueContextAttachment `json:"context_attachments"`
}
type queueContextAttachment struct {
	Action       *string            `json:"action"`
	UpdateFormat *string            `json:"update_format"`
	ID           string             `json:"id"`
	Label        string             `json:"label"`
	Content      string             `json:"content"`
	Data         map[string]any     `json:"data"`
	Files        []queueContextFile `json:"files"`
}
type queueContextFile struct {
	Name      string  `json:"name"`
	SessionID *string `json:"session_id"`
	Path      *string `json:"path"`
}

func textWithin(value string, min, max int) bool {
	n := utf8.RuneCountInString(value)
	return n >= min && n <= max
}
func encodeQueueJSON(value any) ([]byte, error) {
	var b bytes.Buffer
	encoder := json.NewEncoder(&b)
	encoder.SetEscapeHTML(false)
	err := encoder.Encode(value)
	return bytes.TrimSuffix(b.Bytes(), []byte("\n")), err
}
func normalizePreparedOptions(raw json.RawMessage) (json.RawMessage, error) {
	if len(raw) == 0 || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return nil, nil
	}
	invalid := errors.New("Invalid prepared_options")
	var typed preparedQueueOptions
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&typed); err != nil {
		return nil, invalid
	}
	if typed.Mode != nil && *typed.Mode != "planning" && *typed.Mode != "executing" {
		return nil, invalid
	}
	if typed.InputKind != nil && *typed.InputKind != "user" && *typed.InputKind != "external_event" && *typed.InputKind != "system" {
		return nil, invalid
	}
	if typed.ReceivedAt != nil && !textWithin(*typed.ReceivedAt, 1, 64) {
		return nil, invalid
	}
	if typed.TimeZone != nil && !textWithin(*typed.TimeZone, 1, 64) {
		return nil, invalid
	}
	if typed.Reasoning != nil {
		valid := false
		for _, level := range []string{"off", "minimal", "low", "medium", "high", "xhigh", "max"} {
			valid = valid || *typed.Reasoning == level
		}
		if !valid {
			return nil, invalid
		}
	}
	var values map[string]any
	decoder = json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	if err := decoder.Decode(&values); err != nil || values == nil {
		return nil, invalid
	}
	if v, exists := values["context_attachments"]; exists && v == nil {
		return nil, invalid
	}
	for _, field := range []string{"mode", "model", "thinking_override", "reasoning_level", "queue_when_running", "headless", "input_kind", "received_at", "time_zone"} {
		if values[field] == nil {
			delete(values, field)
		}
	}
	if len(typed.Attachments) > 20 {
		return nil, invalid
	}
	seen := map[string]bool{}
	for n, a := range typed.Attachments {
		if !textWithin(a.ID, 1, 128) || !textWithin(a.Label, 1, 512) || ((a.Action == nil || *a.Action != "remove") && !textWithin(a.Content, 1, 64000)) || seen[a.ID] || len(a.Files) > 20 {
			return nil, invalid
		}
		if a.UpdateFormat != nil && *a.UpdateFormat != "snapshot" && *a.UpdateFormat != "diff" {
			return nil, invalid
		}
		if a.Action != nil && *a.Action == "remove" && (a.Content != "" || a.Data != nil || len(a.Files) != 0 || a.UpdateFormat != nil) {
			return nil, invalid
		}
		if a.Action != nil && (*a.Action != "remove" && *a.Action != "restore" || *a.Action == "restore" && a.UpdateFormat == nil) {
			return nil, invalid
		}
		seen[a.ID] = true
		item := values["context_attachments"].([]any)[n].(map[string]any)
		if _, ok := item["content"].(string); !ok {
			return nil, invalid
		}
		if item["action"] == nil {
			delete(item, "action")
		}
		if item["update_format"] == nil {
			delete(item, "update_format")
		}
		if item["data"] == nil {
			delete(item, "data")
		}
		if files, exists := item["files"]; exists && files == nil {
			return nil, invalid
		}
		for i, file := range a.Files {
			if !textWithin(file.Name, 1, 512) || (file.SessionID == nil) != (file.Path == nil) {
				return nil, invalid
			}
			if file.SessionID != nil && !textWithin(*file.SessionID, 1, 128) {
				return nil, invalid
			}
			if file.Path != nil {
				if !textWithin(*file.Path, 1, 2048) || strings.ContainsAny(*file.Path, ":\\") {
					return nil, invalid
				}
				for _, part := range strings.Split(strings.TrimPrefix(*file.Path, "/"), "/") {
					if part == "" || part == "." || part == ".." {
						return nil, invalid
					}
				}
			}
			entry := item["files"].([]any)[i].(map[string]any)
			for _, field := range []string{"session_id", "path"} {
				if entry[field] == nil {
					delete(entry, field)
				}
			}
		}
	}
	if attachments, ok := values["context_attachments"].([]any); ok {
		budget := make([]map[string]any, len(attachments))
		for i, value := range attachments {
			item := value.(map[string]any)
			copy := map[string]any{}
			for k, v := range item {
				copy[k] = v
			}
			if files, ok := copy["files"].([]any); ok && len(files) == 0 {
				delete(copy, "files")
			}
			budget[i] = copy
		}
		encoded, err := encodeQueueJSON(budget)
		if err != nil || queueJSONUTF8Size(encoded) > 256*1024 {
			return nil, invalid
		}
	}
	encoded, err := encodeQueueJSON(values)
	return json.RawMessage(encoded), err
}

// encoding/json escapes U+2028/2029 even with HTML escaping disabled; the
// existing Python UTF-8 budget counts their three-byte characters. Literal
// backslash-u text must retain its encoded length.
func queueJSONUTF8Size(encoded []byte) int {
	size := len(encoded)
	for i := 0; i < len(encoded); i++ {
		if encoded[i] != '\\' || i+1 >= len(encoded) {
			continue
		}
		if encoded[i+1] == '\\' {
			i++
			continue
		}
		if i+5 < len(encoded) && (string(encoded[i+1:i+6]) == "u2028" || string(encoded[i+1:i+6]) == "u2029") {
			size -= 3
			i += 5
		}
	}
	return size
}
