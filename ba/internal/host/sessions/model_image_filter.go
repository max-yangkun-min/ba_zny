package sessions

import (
	"encoding/json"
	"fmt"
	"strings"
)

// ChildImageFilter builds an append-only instruction for the owning writer.
// It targets only existing child tool images, never future reads. Smart-bid
// scripts will request this via the platform in S1 instead of rewriting JSONL.
func ChildImageFilter(entries []Entry) (Entry, int) {
	var ids []string
	count := 0
	for _, entry := range FilterModelImages(entries) {
		_, images := childImageContent(entry)
		if images > 0 && entry.ID != "" {
			ids = append(ids, entry.ID)
			count += images
		}
	}
	return Entry{Kind: "model_image_filter", EntryIDs: ids}, count
}

// FilterModelImages returns copies for LLM context only. History and UI retain
// original images. Both root and child context builders use this same rule.
func FilterModelImages(entries []Entry) []Entry {
	filtered := map[string]bool{}
	for _, entry := range entries {
		if entry.Kind == "model_image_filter" {
			for _, id := range entry.EntryIDs {
				filtered[id] = true
			}
		}
	}
	result := make([]Entry, 0, len(entries))
	for _, entry := range entries {
		if filtered[entry.ID] {
			message, count := childImageContent(entry)
			if count > 0 {
				entry.Message, _ = json.Marshal(message)
				// Newly marshalled Entry must not restore the original rawKnown message.
				entry.rawKnown = nil
			}
		}
		result = append(result, entry)
	}
	return result
}

func childImageContent(entry Entry) (map[string]any, int) {
	if !strings.HasPrefix(entry.LoopName, "agent:") {
		return nil, 0
	}
	var message map[string]any
	if json.Unmarshal(entry.Message, &message) != nil || message["role"] != "tool" {
		return nil, 0
	}
	content, ok := message["content"].([]any)
	if !ok {
		return nil, 0
	}
	var texts []string
	count := 0
	for _, value := range content {
		part, ok := value.(map[string]any)
		if ok && (part["type"] == "image" || part["type"] == "image_url") {
			count++
			continue
		}
		text := fmt.Sprint(value)
		if ok && part["type"] == "text" {
			text = fmt.Sprint(part["text"])
		}
		if strings.TrimSpace(text) != "" {
			texts = append(texts, text)
		}
	}
	if count > 0 {
		texts = append(texts, fmt.Sprintf("[已移除 %d 个子智能体图片内容；结构化识别结果见 图片识别/*.md]", count))
		message["content"] = strings.Join(texts, "\n")
		delete(message, "_runtime_content")
	}
	return message, count
}
