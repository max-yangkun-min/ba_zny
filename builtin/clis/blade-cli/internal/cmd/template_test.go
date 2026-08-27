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

func TestTemplateListUsesHubTemplates(t *testing.T) {
	workspace := t.TempDir()
	chdirForTest(t, workspace)

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/app-dev/templates" {
			t.Fatalf("path = %s", r.URL.Path)
		}
		writeJSON(t, w, map[string]any{
			"items": []map[string]any{
				{
					"id":       "software-factory/hub-dashboard",
					"slug":     "hub-dashboard",
					"title":    "经营仪表盘",
					"summary":  "来自模板中心",
					"category": map[string]string{"id": "data", "label": "数据"},
					"meta":     map[string]any{"stack": []string{"React"}},
				},
				{
					"slug":     "local-app",
					"title":    "模板中心应用",
					"summary":  "同样来自模板中心",
					"category": map[string]string{"id": "app", "label": "应用"},
				},
			},
			"total": 2,
		})
	}))
	t.Cleanup(server.Close)

	out, err := runRootForTest(t, server.URL, "hub", "template", "list", "--json")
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
	if result.Items[0].ID != "software-factory/hub-dashboard" || result.Items[0].Source != "hub" {
		t.Fatalf("first item = %#v", result.Items[0])
	}
	if result.Items[1].ID != "local-app" || result.Items[1].Source != "hub" {
		t.Fatalf("second item = %#v", result.Items[1])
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
		if r.URL.Path != "/api/app-dev/templates/software-factory/demo/download" {
			t.Fatalf("path = %s", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/zip")
		_, _ = w.Write(archive)
	}))
	t.Cleanup(server.Close)
	target := filepath.Join(workspace, "project")

	if _, err := runRootForTest(t, server.URL, "hub", "template", "materialize", "software-factory/demo", target); err != nil {
		t.Fatalf("materialize hub template: %v", err)
	}
	if _, err := os.Stat(filepath.Join(target, "frontend", "index.html")); err != nil {
		t.Fatalf("common root was not stripped: %v", err)
	}
	if _, err := os.Stat(filepath.Join(target, "demo-main")); !os.IsNotExist(err) {
		t.Fatalf("wrapper directory should not remain, stat err = %v", err)
	}
}

func TestTemplateMaterializeReportsPnpmCommandsWithoutRunningPackageManager(t *testing.T) {
	workspace := t.TempDir()
	chdirForTest(t, workspace)
	binDir := t.TempDir()
	marker := filepath.Join(t.TempDir(), "package-manager-ran")
	for _, name := range []string{"npm", "pnpm"} {
		script := "#!/bin/sh\ntouch \"$PACKAGE_MANAGER_MARKER\"\n"
		if err := os.WriteFile(filepath.Join(binDir, name), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PACKAGE_MANAGER_MARKER", marker)
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	archive := makeZip(t, map[string]string{
		"demo-main/package.json":            `{"name":"root"}`,
		"demo-main/frontend/package.json":   `{"name":"frontend"}`,
		"demo-main/frontend/pnpm-lock.yaml": "lockfileVersion: '9.0'",
		"demo-main/frontend/src/main.tsx":   "export {}",
	})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/zip")
		_, _ = w.Write(archive)
	}))
	t.Cleanup(server.Close)
	target := filepath.Join(workspace, "project with quote '")

	out, err := runRootForTest(t, server.URL, "hub", "template", "materialize", "demo", target)
	if err != nil {
		t.Fatalf("materialize hub template: %v", err)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("materialize unexpectedly ran a package manager: %v", err)
	}
	rootCommand := "cd " + shellQuote(target) + " && pnpm install"
	frontendCommand := "cd " + shellQuote(filepath.Join(target, "frontend")) + " && pnpm install --frozen-lockfile"
	if !strings.Contains(out, "Project structure (depth 2):") ||
		!strings.Contains(out, "├── frontend/") ||
		!strings.Contains(out, "│   ├── package.json") ||
		!strings.Contains(out, "Dependencies are not installed") ||
		!strings.Contains(out, rootCommand) ||
		!strings.Contains(out, frontendCommand) {
		t.Fatalf("output = %q", out)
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

func TestExtractTemplateZipRejectsSymlinkedParent(t *testing.T) {
	target := t.TempDir()
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(target, "linked")); err != nil {
		t.Fatal(err)
	}
	archive := makeZip(t, map[string]string{
		"linked/new-file": "escaped",
		"safe/keep":       "safe",
	})

	if _, err := extractTemplateZip(archive, target); err == nil || !strings.Contains(err.Error(), "符号链接") {
		t.Fatalf("symlink parent error = %v", err)
	}
	if _, err := os.Stat(filepath.Join(outside, "new-file")); !os.IsNotExist(err) {
		t.Fatalf("archive escaped target through symlink: %v", err)
	}
}

func TestExtractTemplateZipRollsBackPartialOutput(t *testing.T) {
	target := t.TempDir()
	keep := filepath.Join(target, "keep.txt")
	if err := os.WriteFile(keep, []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	archive := makeZipWithCorruptSecondFile(t)

	if _, err := extractTemplateZip(archive, target); err == nil {
		t.Fatal("expected corrupt archive to fail")
	}
	if _, err := os.Stat(filepath.Join(target, "created", "first.txt")); !os.IsNotExist(err) {
		t.Fatalf("first extracted file was not rolled back: %v", err)
	}
	if _, err := os.Stat(filepath.Join(target, "created")); !os.IsNotExist(err) {
		t.Fatalf("created directory was not rolled back: %v", err)
	}
	if content, err := os.ReadFile(keep); err != nil || string(content) != "keep" {
		t.Fatalf("pre-existing file changed: content=%q err=%v", content, err)
	}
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

func makeZipWithCorruptSecondFile(t *testing.T) []byte {
	t.Helper()
	var buffer bytes.Buffer
	writer := zip.NewWriter(&buffer)
	for _, item := range []struct {
		name    string
		content string
	}{
		{name: "created/first.txt", content: "first-file"},
		{name: "created/second.txt", content: "unique-second-file-content"},
	} {
		header := &zip.FileHeader{Name: item.name, Method: zip.Store}
		entry, err := writer.CreateHeader(header)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := entry.Write([]byte(item.content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	raw := buffer.Bytes()
	index := bytes.Index(raw, []byte("unique-second-file-content"))
	if index < 0 {
		t.Fatal("second file payload not found")
	}
	raw[index] ^= 0xff
	return raw
}
