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
