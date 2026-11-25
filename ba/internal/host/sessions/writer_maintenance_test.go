package sessions

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAppendImagesKeepsModelTextAndExternalizesFrozenInput(t *testing.T) {
	root := writerTestRoot(t)
	writer, err := openTestWriter(root, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	text := strings.Repeat("a", 12*1024)
	image := map[string]any{"type": "image_url", "image_url": map[string]any{"url": "data:image/png;base64,aGVsbG8="}}
	message, _ := json.Marshal(map[string]any{"role": "user", "content": text, "_display_content": []any{image}})
	written, err := writer.AppendImages(context.Background(), Entry{Kind: "message", ID: "image", Message: message})
	if err != nil {
		t.Fatal(err)
	}
	var result struct {
		Content string `json:"content"`
	}
	if err = json.Unmarshal(written.Message, &result); err != nil || result.Content != text {
		t.Fatalf("literal model text changed: %v", err)
	}
	if strings.Contains(string(written.Message), "data:image/") || !strings.Contains(string(written.Message), "/api/sessions/s1/media/") {
		t.Fatalf("display image not normalized: %s", written.Message)
	}
	start, _ := RunStartEntry("run", json.RawMessage(`{"message":[{"type":"image_url","image_url":{"url":"data:image/png;base64,aGVsbG8="}}]}`))
	if _, err = writer.AppendImages(context.Background(), start); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(root, "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	messageLine, startLine, _ := strings.Cut(string(data), "\n")
	if strings.Contains(string(data), "data:image/") || !strings.Contains(messageLine, "__FILE__:") ||
		strings.Contains(startLine, "__FILE__:") {
		t.Fatal("expected an externalized message and an image-normalized run snapshot")
	}
	assets, err := os.ReadDir(filepath.Join(root, "media"))
	if err != nil || len(assets) != 1 {
		t.Fatalf("deduplicated assets=%v error=%v", assets, err)
	}
}
