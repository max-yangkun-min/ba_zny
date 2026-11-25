package client

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestNewReportsAllMissingEnvironmentVariables(t *testing.T) {
	t.Setenv(EnvAPIURL, "")
	t.Setenv(EnvAPIToken, "")
	_, err := New()
	if err == nil {
		t.Fatal("expected configuration error")
	}
	typed := AsTypedError(err)
	if typed == nil || typed.Kind != ErrConfig {
		t.Fatalf("error = %#v, want ErrConfig", err)
	}
	if !strings.Contains(err.Error(), EnvAPIURL) || !strings.Contains(err.Error(), EnvAPIToken) {
		t.Fatalf("error must list both variables: %q", err)
	}
}

func TestPostMultipartFilesPreservesPaths(t *testing.T) {
	tempDir := t.TempDir()
	firstPath := filepath.Join(tempDir, "a.txt")
	secondPath := filepath.Join(tempDir, "b.bin")
	if err := os.WriteFile(firstPath, []byte("alpha"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(secondPath, []byte("beta"), 0o600); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseMultipartForm(1 << 20); err != nil {
			t.Fatal(err)
		}
		if got := r.MultipartForm.Value["paths"]; len(got) != 1 || got[0] != `["input/a.txt","nested/b.bin"]` {
			t.Fatalf("paths = %#v", got)
		}
		files := r.MultipartForm.File["files"]
		if len(files) != 2 {
			t.Fatalf("files = %d", len(files))
		}
		for index, want := range []string{"alpha", "beta"} {
			file, err := files[index].Open()
			if err != nil {
				t.Fatal(err)
			}
			data, err := io.ReadAll(file)
			_ = file.Close()
			if err != nil {
				t.Fatal(err)
			}
			if string(data) != want {
				t.Fatalf("file %d = %q", index, data)
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"uploaded": []string{"a.txt", "b.bin"}})
	}))
	defer server.Close()

	api, err := NewWith(server.URL, "test-token")
	if err != nil {
		t.Fatal(err)
	}
	var result struct {
		Uploaded []string `json:"uploaded"`
	}
	err = api.PostMultipartFiles(
		"/upload",
		nil,
		[]MultipartFile{{Name: "a.txt", Path: firstPath}, {Name: "b.bin", Path: secondPath}},
		[]string{"input/a.txt", "nested/b.bin"},
		&result,
		time.Second,
	)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Uploaded) != 2 {
		t.Fatalf("result = %#v", result)
	}
}

func TestClientErrorUsesJSONDetail(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"detail":"发布容器启动失败：端口已被占用"}`))
	}))
	defer server.Close()

	cli, err := NewWith(server.URL, "test-token")
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	err = cli.Post("/api/published-apps", map[string]string{"session_id": "s1"}, &out)
	if err == nil {
		t.Fatal("expected error")
	}
	if !strings.Contains(err.Error(), "发布容器启动失败：端口已被占用") {
		t.Fatalf("error = %q", err.Error())
	}
	if strings.Contains(err.Error(), "Internal Server Error") {
		t.Fatalf("error should use JSON detail, got %q", err.Error())
	}
}

func TestClientErrorUsesEmptyResponseFallback(t *testing.T) {
	if got, _ := decodeErrorBody(""); got != "<empty response>" {
		t.Fatalf("empty error message = %q", got)
	}
}

func TestSnippetKeepsLongDeployLogsIntact(t *testing.T) {
	logs := strings.Repeat("File \"app.py\", line 1, in <module>\n", 200)
	if got := snippet(logs); got != strings.TrimSpace(logs) {
		t.Fatalf("long deploy logs should not be truncated, got %d chars", len(got))
	}
}

func TestSnippetKeepsHeadAndTailWhenOversized(t *testing.T) {
	head := "发布容器启动失败：部署容器启动后未进入运行状态"
	crash := "ModuleNotFoundError: No module named 'fastapi'"
	body := head + "\n" + strings.Repeat("启动输出噪音行错错错\n", 4000) + crash
	got := snippet(body)
	if !strings.Contains(got, "... (中间内容过长已截断) ...") {
		t.Fatal("oversized body should be truncated in the middle")
	}
	if !strings.HasPrefix(got, head) {
		t.Fatal("truncation must keep the leading error summary")
	}
	if !strings.HasSuffix(got, crash) {
		t.Fatal("truncation must keep the trailing crash line")
	}
	if strings.Contains(got, "�") {
		t.Fatal("truncation must not split a UTF-8 rune")
	}
}

func TestForbiddenPreservesBusinessReason(t *testing.T) {
	err := (&Client{}).handleStatus(http.StatusForbidden, `{"detail":"当前工作区为只读"}`)
	typed := AsTypedError(err)
	if typed == nil || typed.Kind != ErrAuth || typed.Status != http.StatusForbidden || err.Error() != "request denied (status 403): 当前工作区为只读" {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestHTTPFailureClassificationKeepsStructuredGuidance(t *testing.T) {
	for _, tc := range []struct {
		status       int
		body         string
		kind         ErrKind
		code, detail string
	}{
		{402, `{"error":{"code":"insufficient_balance","message":"余额不足"}}`, ErrServer, "insufficient_balance", "余额不足"},
		{403, `{"detail":{"code":"access_denied","user_message":"此工作区为只读"}}`, ErrAuth, "access_denied", "此工作区为只读"},
		{429, `{"detail":null,"error":{"message":"请稍后重试"}}`, ErrServer, "", "请稍后重试"},
	} {
		failure := AsTypedError((&Client{}).handleStatus(tc.status, tc.body))
		if failure == nil || failure.Kind != tc.kind || failure.Status != tc.status || failure.Code != tc.code ||
			failure.Detail != tc.detail || !strings.HasSuffix(failure.Message, tc.detail) {
			t.Errorf("status %d: %+v", tc.status, failure)
		}
	}
}
