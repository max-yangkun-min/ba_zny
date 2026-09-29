package sessions

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestStoreImageAssetRejectsOtherSessionPath(t *testing.T) {
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "session", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := StoreImageAsset(workspace, "../session", []byte("data")); err == nil {
		t.Fatal("cross-session traversal accepted")
	}
	asset, err := StoreImageAsset(workspace, "session", []byte("data"))
	if err != nil {
		t.Fatal(err)
	}
	file, err := OpenImageAsset(workspace, "session", asset, "")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	content, err := io.ReadAll(file)
	if err != nil || string(content) != "data" {
		t.Fatalf("stored asset = %q, %v", content, err)
	}
}

func TestPrepareRunnerImageKeepsModelVariantInSession(t *testing.T) {
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "session", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	var source bytes.Buffer
	if err := png.Encode(&source, image.NewRGBA(image.Rect(0, 0, 3, 2))); err != nil {
		t.Fatal(err)
	}
	asset, err := PrepareRunnerImage(workspace, "session", source.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	if asset.Width != 3 || asset.Height != 2 {
		t.Fatalf("wrong dimensions: %+v", asset)
	}
	url, err := ModelImageDataURL(workspace, "session", asset.AssetID)
	if err != nil || !strings.HasPrefix(url, "data:image/png;base64,") {
		t.Fatalf("model image URL invalid: %q, %v", url, err)
	}
	if _, err := ModelImageDataURL(workspace, "other", asset.AssetID); err == nil {
		t.Fatal("other session could read image")
	}
}

func TestImageMigrationPreservesHistoryAndConcurrentAppend(t *testing.T) {
	workspace := t.TempDir()
	dir := filepath.Join(workspace, "session", ".blade", "history")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	var pngData bytes.Buffer
	if err := png.Encode(&pngData, image.NewRGBA(image.Rect(0, 0, 3, 2))); err != nil {
		t.Fatal(err)
	}
	original := fmt.Sprintf(`{"kind":"message","id":"first","parent_id":null,"message":{"role":"user","content":"请看附件","_runtime_content":[{"type":"text","text":"[附件: chart.png]"},{"type":"image_url","image_url":{"url":"data:image/png;base64,%s","detail":"high"}}]}}`, base64.StdEncoding.EncodeToString(pngData.Bytes())) + "\n"
	path := filepath.Join(dir, "session.jsonl")
	if err := os.WriteFile(path, []byte(original), 0600); err != nil {
		t.Fatal(err)
	}
	var group sync.WaitGroup
	group.Add(2)
	go func() {
		defer group.Done()
		if err := MigrateImages(workspace, "session", true); err != nil {
			t.Error(err)
		}
	}()
	go func() {
		defer group.Done()
		root, err := os.OpenRoot(dir)
		if err != nil {
			t.Error(err)
			return
		}
		defer root.Close()
		lock, err := openImageHistoryLock(root, ".session.jsonl.lock")
		if err != nil {
			t.Error(err)
			return
		}
		defer lock.Close()
		if err = lockImageHistory(lock); err != nil {
			t.Error(err)
			return
		}
		file, err := root.OpenFile("session.jsonl", os.O_APPEND|os.O_WRONLY, 0600)
		if err != nil {
			t.Error(err)
			return
		}
		defer file.Close()
		_, err = file.WriteString("{\"kind\":\"message\",\"id\":\"second\",\"parent_id\":\"first\",\"message\":{\"role\":\"assistant\",\"content\":\"done\"}}\n")
		if err != nil {
			t.Error(err)
		}
	}()
	group.Wait()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(data, []byte("data:image")) {
		t.Fatal("inline image remains")
	}
	lines := bytes.Split(bytes.TrimSpace(data), []byte("\n"))
	if len(lines) != 2 {
		t.Fatalf("lost append: %s", data)
	}
	var first map[string]any
	if err = json.Unmarshal(lines[0], &first); err != nil {
		t.Fatal(err)
	}
	if first["id"] != "first" {
		t.Fatal(first)
	}
	part := first["message"].(map[string]any)["content"].([]any)[1].(map[string]any)["image_url"].(map[string]any)
	url := part["url"].(string)
	if part["detail"] != "high" || part["source_path"] != "chart.png" {
		t.Fatal(part)
	}
	asset := filepath.Base(url)
	file, err := OpenImageAsset(workspace, "session", asset, "")
	if err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(file)
	file.Close()
	if err != nil || !bytes.Equal(got, pngData.Bytes()) {
		t.Fatal("original image changed", err)
	}
	if err = MigrateImages(workspace, "session", true); err != nil {
		t.Fatal(err)
	}
	again, _ := os.ReadFile(path)
	if !bytes.Equal(data, again) {
		t.Fatal("migration not idempotent")
	}
}

func TestImageMigrationFailurePreservesOriginal(t *testing.T) {
	workspace := t.TempDir()
	dir := filepath.Join(workspace, "session", ".blade", "history")
	os.MkdirAll(dir, 0700)
	path := filepath.Join(dir, "session.jsonl")
	data := []byte("{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,%%%\"}}\n")
	os.WriteFile(path, data, 0600)
	if MigrateImages(workspace, "session", true) == nil {
		t.Fatal("expected invalid image error")
	}
	got, _ := os.ReadFile(path)
	if !bytes.Equal(data, got) {
		t.Fatal("history changed on failure")
	}
}

func TestImageAssetRejectsTraversalAndSymlink(t *testing.T) {
	workspace := t.TempDir()
	dir := filepath.Join(workspace, "session", ".blade", "history", "media")
	os.MkdirAll(dir, 0700)
	if _, err := OpenImageAsset(workspace, "session", "../session.jsonl", ""); err == nil {
		t.Fatal("accepted traversal")
	}
	outside := filepath.Join(t.TempDir(), "secret")
	os.WriteFile(outside, []byte("secret"), 0600)
	asset := fmt.Sprintf("%064d", 1)
	if err := os.Symlink(outside, filepath.Join(dir, asset)); err != nil {
		t.Skip(err)
	}
	if _, err := OpenImageAsset(workspace, "session", asset, ""); err == nil {
		t.Fatal("accepted symlink escape")
	}
}

func TestMigrationLeavesDisplayDimensionsToBrowser(t *testing.T) {
	for name, url := range map[string]string{
		"webp": "data:image/webp;base64,UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoIAAQAAUAmJaQAA3AA/vz0AAA=",
		// Encoded 60x30, displayed 30x60 after EXIF orientation 6.
		"rotated_jpeg": "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/4QAiRXhpZgAATU0AKgAAAAgAAQESAAMAAAABAAYAAAAAAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAeADwDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDi6KKK+ZP3EKKKKACiiigAooooAKKKKACiiigAooooAKKKKAP/2Q==",
	} {
		t.Run(name, func(t *testing.T) {
			root, err := os.OpenRoot(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer root.Close()
			part := map[string]any{"type": "image_url", "image_url": map[string]any{"url": url}}
			if _, err := externalizeImageValue(root, "session", part); err != nil {
				t.Fatal(err)
			}
			meta := part["image_url"].(map[string]any)
			if meta["width"] != nil || meta["height"] != nil {
				t.Fatal("migration imposed an aspect ratio", meta)
			}
		})
	}
}

func TestImageMigrationDetectsOnlyImageSources(t *testing.T) {
	asset := fmt.Sprintf("%064d", 1)
	for _, tc := range []struct {
		name, value string
		want        bool
	}{
		{"encoding", `{"encoding":"base64"}`, false},
		{"prose", `{"content":"data:image/png;base64,abc /api/sessions/old/media/` + asset + `"}`, false},
		{"unrelated_source", `{"type":"file","source":{"type":"base64","data":"abc"}}`, false},
		{"inline_url", `{"content":[{"type":"image_url","image_url":{"url":"data:image/png;base64,abc"}}]}`, true},
		{"inline_source", `{"type":"image","source":{"type":"base64","data":"abc"}}`, true},
		{"inline_data", `{"type":"image","data":"abc"}`, true},
		{"same_session", `{"type":"image_url","image_url":{"url":"/api/sessions/session/media/` + asset + `"}}`, false},
		{"imported", `{"type":"image_url","image_url":{"url":"/api/sessions/old/media/` + asset + `"}}`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := hasInlineImages([]byte(tc.value+"\n"), "session"); got != tc.want {
				t.Fatalf("JSONL candidate: got %v want %v", got, tc.want)
			}
			history := History{Entries: []Entry{{Message: json.RawMessage(tc.value)}}}
			if got := HistoryNeedsImageMigration(history, "session"); got != tc.want {
				t.Fatalf("loaded history: got %v want %v", got, tc.want)
			}
		})
	}
}
