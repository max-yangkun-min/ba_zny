package cmd

import (
	"encoding/json"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestKbListForwardsScope(t *testing.T) {
	var path, scope string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path = r.URL.Path
		scope = r.URL.Query().Get("scope")
		writeJSON(t, w, []kbCollection{{ID: 3, Name: "季度报告库", Visibility: "public", OwnerName: "alice", Installed: true, DocCount: 2, ReadyCount: 2}})
	}))
	t.Cleanup(server.Close)
	t.Setenv(envSessionID, "session-1")

	out, err := runRootForTest(t, server.URL, "kb", "list", "--scope", "market")
	if err != nil {
		t.Fatalf("kb list: %v", err)
	}
	if path != "/api/sessions/session-1/hub/kb" || scope != "market" {
		t.Fatalf("path=%s scope=%s", path, scope)
	}
	for _, want := range []string{"#3 季度报告库", "已上架", "[已安装]", "by alice"} {
		if !strings.Contains(out, want) {
			t.Fatalf("output missing %q: %s", want, out)
		}
	}
}

func TestKbSearchBodyShape(t *testing.T) {
	var path string
	var body kbSearchRequest
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path = r.URL.Path
		decodeJSON(t, r, &body)
		writeJSON(t, w, map[string]any{"took_ms": 4, "hits": []map[string]any{{"kb_id": 1, "title": "Q2.pdf", "kb_name": "库", "text": "毛利率下降", "meta": map[string]any{"page": 12.0}, "preview_url": "http://hub/kb/1/docs/2/preview?page=12"}}})
	}))
	t.Cleanup(server.Close)
	t.Setenv(envSessionID, "session-1")

	out, err := runRootForTest(t, server.URL, "kb", "search", "毛利率", "--kb", "1, 7, 1", "--top-k", "3")
	if err != nil {
		t.Fatalf("kb search: %v", err)
	}
	if path != "/api/sessions/session-1/hub/kb:search" {
		t.Fatalf("path = %s", path)
	}
	if body.Query != "毛利率" || body.TopK != 3 || len(body.KbIDs) != 2 || body.KbIDs[0] != 1 || body.KbIDs[1] != 7 {
		t.Fatalf("body = %+v", body)
	}
	for _, want := range []string{"命中 1 · 《Q2.pdf》 第 12 页", "毛利率下降", "原文: http://hub/kb/1/docs/2/preview?page=12"} {
		if !strings.Contains(out, want) {
			t.Fatalf("output missing %q: %s", want, out)
		}
	}
}

func TestKbSearchRejectsMalformedResponse(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, map[string]any{"results": []any{}})
	}))
	t.Cleanup(server.Close)
	t.Setenv(envSessionID, "session-1")

	_, err := runRootForTest(t, server.URL, "kb", "search", "毛利率")
	if err == nil || !strings.Contains(err.Error(), "缺少 hits") {
		t.Fatalf("expected malformed response error, got %v", err)
	}
}

func TestKbSearchRejectsTopKAboveServerLimit(t *testing.T) {
	called := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
	}))
	t.Cleanup(server.Close)
	t.Setenv(envSessionID, "session-1")

	_, err := runRootForTest(t, server.URL, "kb", "search", "毛利率", "--top-k", "81")
	if err == nil || !strings.Contains(err.Error(), "1 到 80") {
		t.Fatalf("expected top-k validation, got %v", err)
	}
	if called {
		t.Fatal("server should not be called for invalid top-k")
	}
}

func TestKbAddUploadsMultipartFiles(t *testing.T) {
	dir := t.TempDir()
	f1 := filepath.Join(dir, "a.md")
	f2 := filepath.Join(dir, "b.txt")
	if err := os.WriteFile(f1, []byte("# 标题\n正文"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(f2, []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	var path string
	var names []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path = r.URL.Path
		_, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil {
			t.Errorf("content-type: %v", err)
		}
		mr := multipart.NewReader(r.Body, params["boundary"])
		for {
			part, err := mr.NextPart()
			if err == io.EOF {
				break
			}
			if err != nil {
				t.Errorf("part: %v", err)
				break
			}
			names = append(names, part.FormName()+":"+part.FileName())
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusAccepted) // bh 的 upload 是 202；Content-Type 必须在 WriteHeader 之前
		writeJSON(t, w, []kbDocument{{ID: 1, Path: "a.md"}, {ID: 2, Path: "b.txt"}})
	}))
	t.Cleanup(server.Close)
	t.Setenv(envSessionID, "session-1")

	out, err := runRootForTest(t, server.URL, "kb", "add", "3", f1, f2)
	if err != nil {
		t.Fatalf("kb add: %v", err)
	}
	if path != "/api/sessions/session-1/hub/kb/3/upload" {
		t.Fatalf("path = %s", path)
	}
	if strings.Join(names, ",") != "files:a.md,files:b.txt" {
		t.Fatalf("parts = %v", names)
	}
	if !strings.Contains(out, "已上传 2 份文档到知识库 #3") {
		t.Fatalf("output = %s", out)
	}
}

func TestKbAddRejectsMissingFileBeforeRequest(t *testing.T) {
	called := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { called = true }))
	t.Cleanup(server.Close)
	t.Setenv(envSessionID, "session-1")
	if _, err := runRootForTest(t, server.URL, "kb", "add", "3", "/nope/missing.pdf"); err == nil {
		t.Fatal("expected error for missing file")
	}
	if called {
		t.Fatal("server should not be called")
	}
}

func TestKbRmWholeLibraryNeedsYes(t *testing.T) {
	var method, path string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		method, path = r.Method, r.URL.Path
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(server.Close)
	t.Setenv(envSessionID, "session-1")

	if _, err := runRootForTest(t, server.URL, "kb", "rm", "3"); err == nil || !strings.Contains(err.Error(), "--yes") {
		t.Fatalf("expected --yes guard, got %v", err)
	}
	if path != "" {
		t.Fatalf("server called without --yes: %s", path)
	}
	// --doc 显式给了但不合法：必须拒绝，绝不能退化成删整库
	for _, bad := range []string{"0", "-1"} {
		if _, err := runRootForTest(t, server.URL, "kb", "rm", "3", "--doc", bad, "--yes"); err == nil || !strings.Contains(err.Error(), "--doc") {
			t.Fatalf("expected --doc validation error for %q, got %v", bad, err)
		}
	}
	if path != "" {
		t.Fatalf("server called with invalid --doc: %s", path)
	}
	if _, err := runRootForTest(t, server.URL, "kb", "rm", "3", "--doc", "12"); err != nil {
		t.Fatalf("rm --doc: %v", err)
	}
	if method != "DELETE" || path != "/api/sessions/session-1/hub/kb/3/documents/12" {
		t.Fatalf("%s %s", method, path)
	}
	if _, err := runRootForTest(t, server.URL, "kb", "rm", "3", "--yes"); err != nil {
		t.Fatalf("rm --yes: %v", err)
	}
	if method != "DELETE" || path != "/api/sessions/session-1/hub/kb/3" {
		t.Fatalf("%s %s", method, path)
	}
}

func TestKbPublishInstallRefreshPaths(t *testing.T) {
	var paths []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		paths = append(paths, r.Method+" "+r.URL.Path)
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(server.Close)
	t.Setenv(envSessionID, "session-1")
	for _, args := range [][]string{
		{"kb", "publish", "3"},
		{"kb", "install", "5"},
		{"kb", "refresh", "3"},
		{"kb", "refresh", "3", "--doc", "9"},
	} {
		if _, err := runRootForTest(t, server.URL, args...); err != nil {
			t.Fatalf("%v: %v", args, err)
		}
	}
	want := []string{
		"POST /api/sessions/session-1/hub/kb/3/publish",
		"POST /api/sessions/session-1/hub/kb/5/install",
		"POST /api/sessions/session-1/hub/kb/3/refresh",
		"POST /api/sessions/session-1/hub/kb/3/documents/9/refresh",
	}
	if strings.Join(paths, "|") != strings.Join(want, "|") {
		t.Fatalf("paths = %v", paths)
	}
}

func TestKbMutationsHonorJSONOutput(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(server.Close)
	t.Setenv(envSessionID, "session-1")

	for _, args := range [][]string{
		{"kb", "publish", "3", "--json"},
		{"kb", "install", "3", "--json"},
		{"kb", "rm", "3", "--doc", "12", "--json"},
		{"kb", "rm", "3", "--yes", "--json"},
	} {
		out, err := runRootForTest(t, server.URL, args...)
		if err != nil {
			t.Fatalf("%v: %v", args, err)
		}
		var parsed map[string]any
		if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &parsed); err != nil {
			t.Fatalf("%v: output is not JSON: %q (%v)", args, out, err)
		}
		if parsed["kb_id"] != float64(3) {
			t.Fatalf("%v: unexpected payload %v", args, parsed)
		}
	}
}
