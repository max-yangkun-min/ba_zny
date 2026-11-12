package chatqueue

import (
	"encoding/json"
	"errors"
	"strings"
)

// DisplayMessage derives queue text without dropping the stored multimodal input.
func DisplayMessage(raw json.RawMessage) (string, error) {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		if strings.TrimSpace(text) == "" {
			return "", errors.New("message is empty")
		}
		return text, nil
	}
	var parts []map[string]json.RawMessage
	if json.Unmarshal(raw, &parts) != nil || len(parts) == 0 {
		return "", errors.New("invalid message")
	}
	var texts []string
	var media []string
	for _, part := range parts {
		var kind string
		if json.Unmarshal(part["type"], &kind) != nil {
			return "", errors.New("invalid message part")
		}
		switch kind {
		case "text":
			var value string
			if json.Unmarshal(part["text"], &value) != nil {
				return "", errors.New("invalid text part")
			}
			texts = append(texts, value)
		case "image_url":
			var image struct {
				URL string `json:"url"`
			}
			if json.Unmarshal(part["image_url"], &image) != nil || image.URL == "" {
				return "", errors.New("invalid image part")
			}
			media = append(media, "[图片]")
		case "file":
			var name, data string
			if json.Unmarshal(part["name"], &name) != nil || json.Unmarshal(part["data"], &data) != nil || name == "" || data == "" {
				return "", errors.New("invalid file part")
			}
			media = append(media, "[文件]")
		default:
			return "", errors.New("invalid message part type")
		}
	}
	if text = strings.Join(texts, "\n"); strings.TrimSpace(text) != "" {
		return text, nil
	}
	if len(media) > 0 {
		return strings.Join(media, " "), nil
	}
	return "", errors.New("message is empty")
}

// CurrentMessage applies the existing versioned queue text edit to the actual
// input. The accepted original remains immutable for duplicate-submit checks.
func (r Receipt) CurrentMessage(content string) (json.RawMessage, error) {
	if len(r.Message) == 0 {
		return json.Marshal(content)
	}
	original, err := DisplayMessage(r.Message)
	if err != nil {
		return nil, err
	}
	if original == content {
		return r.Message, nil
	}
	var text string
	if json.Unmarshal(r.Message, &text) == nil {
		return json.Marshal(content)
	}
	var parts []map[string]json.RawMessage
	if err := json.Unmarshal(r.Message, &parts); err != nil {
		return nil, err
	}
	result := make([]map[string]json.RawMessage, 0, len(parts)+1)
	encoded, _ := json.Marshal(content)
	result = append(result, map[string]json.RawMessage{"type": json.RawMessage(`"text"`), "text": encoded})
	for _, part := range parts {
		var kind string
		_ = json.Unmarshal(part["type"], &kind)
		if kind != "text" {
			result = append(result, part)
		}
	}
	return json.Marshal(result)
}
