package client

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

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
	if got := errorMessage(""); got != "<empty response>" {
		t.Fatalf("empty error message = %q", got)
	}
}

func TestSnippetKeepsLongDeployLogsIntact(t *testing.T) {
	// 部署失败携带的容器日志（数百行 traceback）必须完整保留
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
