package tools

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type feedbackEnvironment struct {
	fakeEnvironment
	files map[string][]byte
}

func (e *feedbackEnvironment) ReadFile(_ context.Context, name string, limit int) ([]byte, error) {
	data, ok := e.files[name]
	if !ok {
		return nil, os.ErrNotExist
	}
	if len(data) > limit {
		return data[:limit], nil
	}
	return data, nil
}

func TestPlatformFeedbackUploadsSandboxScreenshots(t *testing.T) {
	var receivedBody, receivedPageURL, receivedSession, receivedToken string
	var imageNames []string
	var imageBytes []string
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/internal/runner/feedback" {
			t.Errorf("unexpected path: %s", r.URL.Path)
			return
		}
		receivedSession = r.URL.Query().Get("session_id")
		receivedToken = r.Header.Get("X-Blade-User-Token")
		if err := r.ParseMultipartForm(1 << 20); err != nil {
			t.Errorf("multipart: %v", err)
			return
		}
		receivedBody, receivedPageURL = r.FormValue("body"), r.FormValue("page_url")
		for _, header := range r.MultipartForm.File["files"] {
			file, err := header.Open()
			if err != nil {
				t.Errorf("open image: %v", err)
				return
			}
			data := make([]byte, 64)
			read, _ := file.Read(data)
			file.Close()
			imageNames = append(imageNames, header.Filename)
			imageBytes = append(imageBytes, string(data[:read]))
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":200,"body":{"thread_id":"t1","message_id":"m1"}}`))
	}))
	defer gateway.Close()

	api, _ := serverapi.New(gateway.URL, make([]byte, 32))
	api.EnablePluginGateway(gateway.URL)
	png := append([]byte("\x89PNG\r\n\x1a\n"), []byte("rest-of-image")...)
	d := &Dispatcher{
		api:       api,
		execution: &feedbackEnvironment{files: map[string][]byte{"/root/work/shots/error.png": png}},
		env:       map[string]string{"BLADE_API_TOKEN": "run-token"},
		lookup:    serverapi.Lookup{SessionID: "s1", UserID: "alice"},
		spec:      serverapi.RunSpec{SessionID: "s1", Mode: "executing", CWD: "/root/work"},
	}
	result := d.platformRun(context.Background(), "feedback", "create", map[string]any{
		"description": "登录后一直转圈\n1. 打开首页\n期望进入首页，实际一直转圈",
		"page_url":    "https://example.com/app",
		"images":      []any{"shots/error.png"},
	})
	if result.IsError || !strings.Contains(result.Output, `"thread_id":"t1"`) {
		t.Fatalf("feedback not submitted: %+v", result)
	}
	if receivedSession != "s1" || receivedToken != "run-token" || receivedPageURL != "https://example.com/app" || !strings.Contains(receivedBody, "期望进入首页") {
		t.Fatalf("upload changed: session=%q token=%q url=%q body=%q", receivedSession, receivedToken, receivedPageURL, receivedBody)
	}
	if len(imageNames) != 1 || imageNames[0] != "error.png" || imageBytes[0] != string(png) {
		t.Fatalf("image changed: %v %q", imageNames, imageBytes)
	}
}

func TestPlatformFeedbackRejectsNonImageFiles(t *testing.T) {
	called := false
	gateway := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { called = true }))
	defer gateway.Close()
	api, _ := serverapi.New(gateway.URL, make([]byte, 32))
	api.EnablePluginGateway(gateway.URL)
	d := &Dispatcher{
		api:       api,
		execution: &feedbackEnvironment{files: map[string][]byte{"/root/work/notes.txt": []byte("plain text")}},
		env:       map[string]string{"BLADE_API_TOKEN": "run-token"},
		lookup:    serverapi.Lookup{SessionID: "s1", UserID: "alice"},
		spec:      serverapi.RunSpec{SessionID: "s1", Mode: "executing", CWD: "/root/work"},
	}
	result := d.platformRun(context.Background(), "feedback", "create", map[string]any{
		"description": "一直转圈",
		"images":      []any{"notes.txt"},
	})
	if !result.IsError || !strings.Contains(result.Output, "不是 JPG、PNG、GIF 或 WEBP 图片") || called {
		t.Fatalf("non-image accepted: %+v called=%v", result, called)
	}
}

func TestFeedbackSubmitErrorPrefersServiceDetail(t *testing.T) {
	err := feedbackSubmitError(&serverapi.StatusError{Path: "/api/feedback", Code: 400, Body: `{"detail":"请填写问题，或至少上传一张图片"}`})
	if err == nil || err.Error() != "请填写问题，或至少上传一张图片" {
		t.Fatalf("detail not surfaced: %v", err)
	}
}
