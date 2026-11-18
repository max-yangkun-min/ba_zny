package server

import (
	"context"
	"encoding/json"
	"errors"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/platformtools"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
)

func TestFeedbackRunnerBridgeForwardsMultipartAsSessionOwner(t *testing.T) {
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/feedback" || r.URL.RawQuery != "" {
			t.Errorf("unexpected upstream request: %s?%s", r.URL.Path, r.URL.RawQuery)
		}
		if r.Header.Get("Authorization") != "Bearer user-token" || r.Header.Get(feedbackUserTokenHeader) != "" {
			t.Errorf("identity header not rewritten: %v", r.Header)
		}
		if err := r.ParseMultipartForm(1 << 20); err != nil {
			t.Errorf("multipart body not forwarded: %v", err)
			return
		}
		if r.FormValue("body") != "登录后一直转圈\n期望进入首页" || r.FormValue("page_url") != "https://example.com/app" {
			t.Errorf("fields changed: %v", r.MultipartForm.Value)
		}
		file, header, err := r.FormFile("files")
		if err != nil {
			t.Errorf("image missing: %v", err)
			return
		}
		defer file.Close()
		buffer := make([]byte, 16)
		read, _ := file.Read(buffer)
		if header.Filename != "error.png" || string(buffer[:read]) != "image-bytes" {
			t.Errorf("image changed: %s %q", header.Filename, string(buffer[:read]))
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"thread_id":"t1","message_id":"m1"}`))
	})
	identity := func(_ context.Context, r *http.Request) (string, *bladeauth.Claims, error) {
		if r.Header.Get("Authorization") != "Bearer user-token" {
			return "", nil, errors.New("bad token")
		}
		return "u1", nil, nil
	}
	owner := func(_ *http.Request, sessionID, userID string) bool {
		return sessionID == "s1" && userID == "u1"
	}
	bridge := feedbackRunnerHandler(next, identity, owner)

	var body strings.Builder
	writer := multipart.NewWriter(&body)
	_ = writer.WriteField("body", "登录后一直转圈\n期望进入首页")
	_ = writer.WriteField("page_url", "https://example.com/app")
	part, _ := writer.CreateFormFile("files", "error.png")
	_, _ = part.Write([]byte("image-bytes"))
	_ = writer.Close()

	request := httptest.NewRequest(http.MethodPost, "/api/internal/runner/feedback?session_id=s1&user_id=u1", strings.NewReader(body.String()))
	request.Header.Set("Content-Type", writer.FormDataContentType())
	request.Header.Set(feedbackUserTokenHeader, "user-token")
	response := httptest.NewRecorder()
	bridge.ServeHTTP(response, request)

	var result platformtools.APIResponse
	if json.Unmarshal(response.Body.Bytes(), &result) != nil || result.Status != 200 || !strings.Contains(string(result.Body), `"thread_id":"t1"`) {
		t.Fatalf("feedback result not forwarded: %s", response.Body.String())
	}
}

func TestFeedbackRunnerBridgeRejectsAnotherSessionsOwner(t *testing.T) {
	called := false
	next := http.HandlerFunc(func(http.ResponseWriter, *http.Request) { called = true })
	identity := func(context.Context, *http.Request) (string, *bladeauth.Claims, error) { return "u1", nil, nil }
	owner := func(*http.Request, string, string) bool { return false }
	request := httptest.NewRequest(http.MethodPost, "/api/internal/runner/feedback?session_id=other&user_id=u1", strings.NewReader(""))
	request.Header.Set(feedbackUserTokenHeader, "user-token")
	response := httptest.NewRecorder()
	feedbackRunnerHandler(next, identity, owner).ServeHTTP(response, request)
	if response.Code != http.StatusForbidden || called {
		t.Fatalf("foreign session reached upstream: %d called=%v", response.Code, called)
	}
}
