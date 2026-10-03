package sessions

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/png"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestModelImageLazilyDerivesConcurrentHistoricalAsset(t *testing.T) {
	root := writerTestRoot(t)
	workspace := filepath.Dir(filepath.Dir(filepath.Dir(root)))
	value := image.NewRGBA(image.Rect(0, 0, 2, 2))
	value.Set(0, 0, color.RGBA{R: 255, A: 255})
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, value); err != nil {
		t.Fatal(err)
	}
	asset, err := StoreImageAsset(workspace, "s1", encoded.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			url, err := ModelImageDataURL(workspace, "s1", asset)
			if err != nil || !strings.HasPrefix(url, "data:image/png;base64,") {
				t.Errorf("derived url=%q error=%v", url, err)
			}
		}()
	}
	wg.Wait()
	original, err := OpenImageAsset(workspace, "s1", asset, "")
	if err != nil {
		t.Fatal(err)
	}
	original.Close()
	if _, err = ModelImageDataURL(workspace, "s1", "../"+asset); err == nil {
		t.Fatal("unsafe asset accepted")
	}
}

func TestInputAttachmentMarkersUseExecutionReaderWithSafeRelativePaths(t *testing.T) {
	root := writerTestRoot(t)
	workspace := filepath.Dir(filepath.Dir(filepath.Dir(root)))
	var data bytes.Buffer
	if err := png.Encode(&data, image.NewRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	var paths []string
	read := func(_ context.Context, path string) ([]byte, error) {
		paths = append(paths, path)
		return data.Bytes(), nil
	}
	text := "[附件: 图.png] 已上传到工作区路径: images/图.png\n[附件: duplicate.png] 已上传到工作区路径: images/图.png\n[附件: ../private.png]\n[附件: /private.png]"
	prepared, err := PrepareInputAttachments(context.Background(), workspace, "s1", text, read)
	if err != nil {
		t.Fatal(err)
	}
	parts, ok := prepared.([]any)
	if !ok || len(parts) != 2 || len(paths) != 1 || paths[0] != "images/图.png" {
		t.Fatalf("parts=%v paths=%v", prepared, paths)
	}
	if parts[0].(map[string]any)["text"] != text {
		t.Fatal("changed visible attachment text")
	}
	url := parts[1].(map[string]any)["image_url"].(map[string]any)
	if url["source_path"] != "images/图.png" || !strings.HasPrefix(url["url"].(string), "/api/sessions/s1/media/") {
		t.Fatalf("wrong owned image: %v", url)
	}
}
