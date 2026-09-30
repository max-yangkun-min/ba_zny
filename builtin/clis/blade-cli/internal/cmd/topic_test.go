package cmd

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestTopicFilesListUsesSessionAndMetadata(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "session")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/topic-agent/files" || r.URL.Query().Get("session_id") != "session" || r.Header.Get("Authorization") != "Bearer test-token" {
			t.Errorf("request=%s %v", r.URL, r.Header)
		}
		writeJSON(t, w, topicAssetsResponse{GroupID: "topic", Items: []topicAsset{{Path: "docs", IsDir: true}, {Path: "docs/report.txt", Size: 7, SubmittedByName: "王同事", UpdatedAt: "2026-09-30T08:00:00Z", Message: "整理好了"}}})
	}))
	defer server.Close()
	out, err := runRootForTest(t, server.URL, "topic", "files", "ls")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"docs/", "docs/report.txt", "7 字节", "王同事", "整理好了"} {
		if !strings.Contains(out, want) {
			t.Fatalf("missing %s in %s", want, out)
		}
	}
}
func TestTopicFilesPutStreamsExplicitCopy(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "session")
	source := filepath.Join(t.TempDir(), "报告.txt")
	if err := os.WriteFile(source, []byte("draft"), 0600); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.Query().Get("session_id") != "session" || r.URL.Query().Get("path") != "成果/报告.txt" || r.URL.Query().Get("message") != "" {
			t.Errorf("request=%s %s", r.Method, r.URL)
		}
		reader, err := r.MultipartReader()
		if err != nil {
			t.Error(err)
			return
		}
		part, err := reader.NextPart()
		if err != nil {
			t.Error(err)
			return
		}
		value, err := io.ReadAll(part)
		if err != nil || part.FormName() != "message" || string(value) != "reviewed" {
			t.Errorf("message: %s %v", value, err)
		}
		part, err = reader.NextPart()
		if err != nil {
			t.Error(err)
			return
		}
		data, err := io.ReadAll(part)
		if err != nil || part.FormName() != "file" || string(data) != "draft" {
			t.Errorf("part=%s data=%s err=%v", part.FormName(), data, err)
		}
		writeJSON(t, w, map[string]any{"file": topicAsset{Path: "成果/报告.txt"}})
	}))
	defer server.Close()
	out, err := runRootForTest(t, server.URL, "topic", "files", "put", source, "--to", "成果", "-m", "reviewed")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "成果/报告.txt") {
		t.Fatal(out)
	}
	data, err := os.ReadFile(source)
	if err != nil || string(data) != "draft" {
		t.Fatalf("source changed: %s %v", data, err)
	}
}
func TestTopicFilesGetAtomicAndServerErrors(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "session")
	target := filepath.Join(t.TempDir(), "report.txt")
	os.WriteFile(target, []byte("old draft"), 0600)
	failed := true
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/topic-agent/files/content" || r.URL.Query().Get("path") != "docs/report.txt" {
			t.Errorf("request=%s", r.URL)
		}
		if failed {
			w.WriteHeader(400)
			io.WriteString(w, `{"detail":"这个会话没有关联主题"}`)
			return
		}
		io.WriteString(w, "new asset")
	}))
	defer server.Close()
	_, err := runRootForTest(t, server.URL, "topic", "files", "get", "docs/report.txt", target)
	if err == nil || !strings.Contains(err.Error(), "这个会话没有关联主题") {
		t.Fatalf("error lost: %v", err)
	}
	data, _ := os.ReadFile(target)
	if string(data) != "old draft" {
		t.Fatal("failed download truncated draft")
	}
	failed = false
	if _, err = runRootForTest(t, server.URL, "topic", "files", "get", "docs/report.txt", target); err != nil {
		t.Fatal(err)
	}
	data, _ = os.ReadFile(target)
	if string(data) != "new asset" {
		t.Fatal(string(data))
	}
	entries, _ := os.ReadDir(filepath.Dir(target))
	if len(entries) != 1 {
		t.Fatal("temporary download leaked", entries)
	}
}
func TestTopicFilesPutRejectsOversizeBeforeNetwork(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "session")
	file, err := os.Create(filepath.Join(t.TempDir(), "large"))
	if err != nil {
		t.Fatal(err)
	}
	if err = file.Truncate(topicFileLimit + 1); err != nil {
		t.Fatal(err)
	}
	file.Close()
	_, err = runRootForTest(t, "http://127.0.0.1:1", "topic", "files", "put", file.Name())
	if err == nil || !strings.Contains(err.Error(), "100MB") {
		t.Fatal(err)
	}
}

func TestTopicFilesGetLeadingHyphenUsesArgumentSeparator(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "session")
	target := filepath.Join(t.TempDir(), "download")
	called := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
		if r.URL.Query().Get("path") != "--help" {
			t.Error(r.URL.String())
		}
		io.WriteString(w, "file named like a flag")
	}))
	defer server.Close()
	if _, err := runRootForTest(t, server.URL, "topic", "files", "get", "--", "--help", target); err != nil {
		t.Fatal(err)
	}
	if !called {
		t.Fatal("filename interpreted as help flag")
	}
	data, err := os.ReadFile(target)
	if err != nil || string(data) != "file named like a flag" {
		t.Fatal(string(data), err)
	}
}
