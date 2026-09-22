package cmd

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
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

func TestUiURLRegistersSessionPreview(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "session-1")
	var registered struct {
		URL string `json:"url"`
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/sessions/session-1/preview-url" {
			t.Fatalf("request = %s %s", r.Method, r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&registered); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, map[string]string{"preview_url": registered.URL})
	}))
	defer server.Close()

	if _, err := runRootForTest(t, server.URL, "ui", "--url", "http://localhost:21003/app"); err != nil {
		t.Fatal(err)
	}

	if registered.URL != "http://localhost:21003/app" {
		t.Fatalf("registered url = %q", registered.URL)
	}
}

func TestUiHTMLOutputsInlineMetaJSON(t *testing.T) {
	dir := t.TempDir()
	chdirForTest(t, dir)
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

func TestUiHTMLSourcePathUsesResolvedFileIdentity(t *testing.T) {
	workspace := t.TempDir()
	for _, dir := range []string{".agent", "output"} {
		if err := os.Mkdir(filepath.Join(workspace, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(workspace, "output", "report.html")
	if err := os.WriteFile(path, []byte("<p>report</p>"), 0o644); err != nil {
		t.Fatal(err)
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		t.Fatal(err)
	}
	chdirForTest(t, filepath.Join(workspace, "output"))
	for _, input := range []string{path, "report.html", "../output/./report.html"} {
		out, err := runRootForTest(t, "", "ui", "--html", input, "--preview")
		if err != nil {
			t.Fatal(err)
		}
		var payload uiPayload
		if err := json.Unmarshal([]byte(out), &payload); err != nil {
			t.Fatal(err)
		}
		if payload.Meta.UI.SourcePath != resolved {
			t.Fatalf("sourcePath = %q, want %q", payload.Meta.UI.SourcePath, resolved)
		}
	}
}

func TestUiRejectsURLAndHTMLTogether(t *testing.T) {
	dir := t.TempDir()
	chdirForTest(t, dir)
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
	chdirForTest(t, dir)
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

func TestUiPreviewReferencesLargeHTMLWithoutSendingContent(t *testing.T) {
	dir := t.TempDir()
	chdirForTest(t, dir)
	path := "large.html"
	if err := os.WriteFile(path, []byte(strings.Repeat("x", maxUIHTMLBytes+1)), 0o644); err != nil {
		t.Fatal(err)
	}
	out, err := runRootForTest(t, "", "ui", "--html", path, "--preview")
	if err != nil {
		t.Fatal(err)
	}
	var payload uiPayload
	if err := json.Unmarshal([]byte(out), &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Meta.UI.SourcePath == "" || payload.Meta.UI.ResourceHTML != "" || len(out) > 1024 {
		t.Fatalf("preview must only reference the file: %s", out)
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
	chdirForTest(t, workspace)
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
