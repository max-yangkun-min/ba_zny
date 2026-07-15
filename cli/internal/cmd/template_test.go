package cmd

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestTemplateListCombinesSolutionAndHubTemplates(t *testing.T) {
	workspace := makeTemplateWorkspace(t)
	chdirForTest(t, workspace)

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/app-dev/templates" {
			t.Fatalf("path = %s", r.URL.Path)
		}
		writeJSON(t, w, map[string]any{
			"items": []map[string]any{
				{
					"slug":     "hub-dashboard",
					"title":    "经营仪表盘",
					"summary":  "来自模板中心",
					"category": map[string]string{"id": "data", "label": "数据"},
					"meta":     map[string]any{"stack": []string{"React"}},
				},
				{
					"slug":     "local-app",
					"title":    "模板中心同名项",
					"summary":  "不应覆盖 Solution 内置模板",
					"category": map[string]string{"id": "app", "label": "应用"},
				},
			},
			"total": 2,
		})
	}))
	t.Cleanup(server.Close)

	out, err := runRootForTest(t, server.URL, "template", "list", "--json")
	if err != nil {
		t.Fatalf("template list: %v", err)
	}
	var result templateListResult
	if err := json.Unmarshal([]byte(out), &result); err != nil {
		t.Fatalf("decode output: %v\n%s", err, out)
	}
	if result.Total != 2 {
		t.Fatalf("total = %d, want 2", result.Total)
	}
	if result.Items[0].ID != "local-app" || result.Items[0].Source != "solution" {
		t.Fatalf("first item = %#v", result.Items[0])
	}
	if result.Items[1].ID != "hub-dashboard" || result.Items[1].Source != "hub" {
		t.Fatalf("second item = %#v", result.Items[1])
	}
}

func TestTemplateMaterializeCopiesLocalTemplateWithoutManifest(t *testing.T) {
	workspace := makeTemplateWorkspace(t)
	chdirForTest(t, workspace)
	target := filepath.Join(workspace, "project")

	if _, err := runRootForTest(t, "http://unused.test", "template", "materialize", "local-app", target); err != nil {
		t.Fatalf("materialize local template: %v", err)
	}
	content, err := os.ReadFile(filepath.Join(target, "src", "app.txt"))
	if err != nil {
		t.Fatalf("read materialized file: %v", err)
	}
	if string(content) != "hello" {
		t.Fatalf("content = %q", content)
	}
	if _, err := os.Stat(filepath.Join(target, localTemplateManifest)); !os.IsNotExist(err) {
		t.Fatalf("manifest should not be copied, stat err = %v", err)
	}
}

func TestTemplateMaterializeHubArchiveStripsCommonRoot(t *testing.T) {
	workspace := t.TempDir()
	chdirForTest(t, workspace)
	archive := makeZip(t, map[string]string{
		"demo-main/frontend/index.html": "<h1>demo</h1>",
		"demo-main/backend/app.py":      "app = True",
	})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/app-dev/templates/demo/download" {
			t.Fatalf("path = %s", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/zip")
		_, _ = w.Write(archive)
	}))
	t.Cleanup(server.Close)
	target := filepath.Join(workspace, "project")

	if _, err := runRootForTest(t, server.URL, "template", "materialize", "demo", target); err != nil {
		t.Fatalf("materialize hub template: %v", err)
	}
	if _, err := os.Stat(filepath.Join(target, "frontend", "index.html")); err != nil {
		t.Fatalf("common root was not stripped: %v", err)
	}
	if _, err := os.Stat(filepath.Join(target, "demo-main")); !os.IsNotExist(err) {
		t.Fatalf("wrapper directory should not remain, stat err = %v", err)
	}
}

func TestExtractTemplateZipRejectsTraversalAndExistingFiles(t *testing.T) {
	target := t.TempDir()
	malicious := makeZip(t, map[string]string{"../secret.txt": "secret"})
	if _, err := extractTemplateZip(malicious, target); err == nil || !strings.Contains(err.Error(), "不安全路径") {
		t.Fatalf("traversal error = %v", err)
	}

	existing := filepath.Join(target, "index.html")
	if err := os.WriteFile(existing, []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	archive := makeZip(t, map[string]string{"index.html": "replace"})
	if _, err := extractTemplateZip(archive, target); err == nil || !strings.Contains(err.Error(), "已存在") {
		t.Fatalf("conflict error = %v", err)
	}
	content, err := os.ReadFile(existing)
	if err != nil || string(content) != "keep" {
		t.Fatalf("existing file changed: content=%q err=%v", content, err)
	}
}

func makeTemplateWorkspace(t *testing.T) string {
	t.Helper()
	workspace := t.TempDir()
	templateDir := filepath.Join(workspace, filepath.FromSlash(localTemplatesRelativePath), "local-app")
	if err := os.MkdirAll(filepath.Join(templateDir, "src"), 0o755); err != nil {
		t.Fatal(err)
	}
	manifest := "id: local-app\ntitle: 本地应用\nsummary: Solution 内置模板\nstack:\n  - React\n"
	if err := os.WriteFile(filepath.Join(templateDir, localTemplateManifest), []byte(manifest), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(templateDir, "src", "app.txt"), []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	return workspace
}

func chdirForTest(t *testing.T, dir string) {
	t.Helper()
	previous, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(dir); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(previous); err != nil {
			t.Errorf("restore cwd: %v", err)
		}
	})
}

func makeZip(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var buffer bytes.Buffer
	writer := zip.NewWriter(&buffer)
	for name, content := range files {
		entry, err := writer.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := entry.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}
