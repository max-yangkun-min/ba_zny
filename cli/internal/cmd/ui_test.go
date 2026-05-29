package cmd

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestUiURLOutputsPreviewMetaJSON(t *testing.T) {
	out, err := runRootForTest(t, "", "ui", "--url", "http://localhost:5000", "--title", "预览")
	if err != nil {
		t.Fatal(err)
	}

	var payload uiPayload
	if err := json.Unmarshal([]byte(out), &payload); err != nil {
		t.Fatal(err)
	}
	got := payload.Meta.UI
	if got.ResourceURI != "http://localhost:5000" {
		t.Fatalf("resourceUri = %q", got.ResourceURI)
	}
	if got.Target != "preview" {
		t.Fatalf("target = %q, want preview", got.Target)
	}
	if got.Height != 240 {
		t.Fatalf("height = %d, want 240", got.Height)
	}
	if got.Title != "预览" {
		t.Fatalf("title = %q", got.Title)
	}
}

func TestUiHTMLOutputsInlineMetaJSON(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	path := "demo.html"
	if err := os.WriteFile(path, []byte("<main>hello</main>"), 0o644); err != nil {
		t.Fatal(err)
	}

	out, err := runRootForTest(t, "", "ui", "--html", path, "--height", "360")
	if err != nil {
		t.Fatal(err)
	}

	var payload uiPayload
	if err := json.Unmarshal([]byte(out), &payload); err != nil {
		t.Fatal(err)
	}
	got := payload.Meta.UI
	if got.ResourceHTML != "<main>hello</main>" {
		t.Fatalf("resourceHTML = %q", got.ResourceHTML)
	}
	if got.Target != "inline" {
		t.Fatalf("target = %q, want inline", got.Target)
	}
	if got.Height != 360 {
		t.Fatalf("height = %d, want 360", got.Height)
	}
}

func TestUiRejectsURLAndHTMLTogether(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	path := "demo.html"
	if err := os.WriteFile(path, []byte("<main>hello</main>"), 0o644); err != nil {
		t.Fatal(err)
	}

	_, err := runRootForTest(t, "", "ui", "--url", "http://localhost:5000", "--html", path)
	if err == nil {
		t.Fatal("expected error")
	}
	if !strings.Contains(err.Error(), "必须且只能指定一个") {
		t.Fatalf("error = %v", err)
	}
}

func TestUiRejectsLargeHTML(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	path := "large.html"
	if err := os.WriteFile(path, []byte(strings.Repeat("x", maxUIHTMLBytes+1)), 0o644); err != nil {
		t.Fatal(err)
	}

	_, err := runRootForTest(t, "", "ui", "--html", path)
	if err == nil {
		t.Fatal("expected error")
	}
	if !strings.Contains(err.Error(), "200KB") {
		t.Fatalf("error = %v", err)
	}
}

func TestUiRejectsIncompleteURL(t *testing.T) {
	_, err := runRootForTest(t, "", "ui", "--url", "localhost:5000")
	if err == nil {
		t.Fatal("expected error")
	}
	if !strings.Contains(err.Error(), "完整 URL") {
		t.Fatalf("error = %v", err)
	}
}

func TestUiRejectsHTMLOutsideWorkspace(t *testing.T) {
	workspace := t.TempDir()
	outsideDir := t.TempDir()
	t.Chdir(workspace)
	path := filepath.Join(outsideDir, "demo.html")
	if err := os.WriteFile(path, []byte("<main>hello</main>"), 0o644); err != nil {
		t.Fatal(err)
	}

	_, err := runRootForTest(t, "", "ui", "--html", path)
	if err == nil {
		t.Fatal("expected error")
	}
	if !strings.Contains(err.Error(), "当前工作区内") {
		t.Fatalf("error = %v", err)
	}
}
