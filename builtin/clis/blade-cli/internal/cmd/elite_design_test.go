package cmd

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestEliteDesignShowEmitsPreviewUiMeta(t *testing.T) {
	out, err := runRootForTest(t, "http://127.0.0.1:0", "elite-design", "show", "sid-123")
	if err != nil {
		t.Fatalf("show failed: %v", err)
	}
	// 整段 stdout 必须是纯 JSON，host 的 _tool_ui_meta 才能解析 output 字段。
	var parsed struct {
		SessionID string `json:"session_id"`
		URL       string `json:"url"`
		Meta      struct {
			UI struct {
				Target      string `json:"target"`
				ResourceURI string `json:"resourceUri"`
				Title       string `json:"title"`
				Height      int    `json:"height"`
			} `json:"ui"`
		} `json:"_meta"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &parsed); err != nil {
		t.Fatalf("show output is not pure JSON: %v\n%s", err, out)
	}
	if parsed.Meta.UI.Target != "preview" {
		t.Fatalf("ui.target = %q, want preview", parsed.Meta.UI.Target)
	}
	if parsed.Meta.UI.ResourceURI != "/elite-design/sid-123" {
		t.Fatalf("ui.resourceUri = %q", parsed.Meta.UI.ResourceURI)
	}
	if parsed.Meta.UI.Title != eliteDesignPreviewTitle {
		t.Fatalf("ui.title = %q", parsed.Meta.UI.Title)
	}
	if parsed.Meta.UI.Height <= 0 {
		t.Fatalf("ui.height = %d, want positive", parsed.Meta.UI.Height)
	}
	if parsed.SessionID != "sid-123" {
		t.Fatalf("session_id = %q", parsed.SessionID)
	}
}

func TestEliteDesignCreateUsesBuiltinSolution(t *testing.T) {
	var capturedBody map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/api/sessions" {
			defer func() { _ = r.Body.Close() }()
			raw, _ := io.ReadAll(r.Body)
			if err := json.Unmarshal(raw, &capturedBody); err != nil {
				t.Fatalf("bad request body: %v", err)
			}
			writeJSON(t, w, map[string]any{"session_id": "new-sid"})
			return
		}
		http.Error(w, "unexpected "+r.URL.Path, http.StatusNotFound)
	}))
	defer server.Close()

	// 不带 prompt：只建会话，不触发 socket，便于纯 REST 断言。
	out, err := runRootForTest(t, server.URL, "elite-design", "create")
	if err != nil {
		t.Fatalf("create failed: %v", err)
	}
	if capturedBody["solution_id"] != "elite-design" {
		t.Fatalf("solution_id = %v, want elite-design", capturedBody["solution_id"])
	}
	if capturedBody["biz_role_id"] != "elite-design-designer" {
		t.Fatalf("biz_role_id = %v, want elite-design-designer", capturedBody["biz_role_id"])
	}
	if _, hasIntent := capturedBody["intent"]; hasIntent {
		t.Fatalf("intent should be omitted when no prompt, got %v", capturedBody["intent"])
	}
	// create 应马上返回 session_id 并推送面板：输出是带 _meta.ui(target=preview) 的纯 JSON。
	var parsed struct {
		SessionID string `json:"session_id"`
		Meta      struct {
			UI struct {
				Target      string `json:"target"`
				ResourceURI string `json:"resourceUri"`
				Height      int    `json:"height"`
			} `json:"ui"`
		} `json:"_meta"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &parsed); err != nil {
		t.Fatalf("create output is not pure JSON: %v\n%s", err, out)
	}
	if parsed.SessionID != "new-sid" {
		t.Fatalf("session_id = %q", parsed.SessionID)
	}
	if parsed.Meta.UI.Target != "preview" || parsed.Meta.UI.ResourceURI != "/elite-design/new-sid" {
		t.Fatalf("create did not push panel: ui=%+v", parsed.Meta.UI)
	}
	if parsed.Meta.UI.Height <= 0 {
		t.Fatalf("create ui.height = %d, want positive", parsed.Meta.UI.Height)
	}
}

func TestEliteDesignSendIsRegisteredAndUsesSession(t *testing.T) {
	var requestedPath string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requestedPath = r.URL.Path
		if r.Method == http.MethodGet && r.URL.Path == "/api/sessions/design-sid" {
			writeJSON(t, w, map[string]any{"id": "design-sid", "status": "running"})
			return
		}
		http.Error(w, "unexpected "+r.URL.Path, http.StatusNotFound)
	}))
	defer server.Close()

	_, err := runRootForTest(t, server.URL, "elite-design", "send", "design-sid", "把首页改成企业采购")
	if err == nil {
		t.Fatal("send should stop when the target design session is already running")
	}
	if !strings.Contains(err.Error(), "already has a running chat") {
		t.Fatalf("error = %v, want running-session guard", err)
	}
	if requestedPath != "/api/sessions/design-sid" {
		t.Fatalf("requested path = %q", requestedPath)
	}
}

func TestEliteDesignExportDownloadsPrototypeZip(t *testing.T) {
	payload := []byte("PK\x03\x04 fake-prototype-zip")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/api/sessions/sid-1/download-dir/product-spec" {
			w.Header().Set("Content-Type", "application/zip")
			_, _ = w.Write(payload)
			return
		}
		http.Error(w, "unexpected "+r.URL.Path, http.StatusNotFound)
	}))
	defer server.Close()

	out := filepath.Join(t.TempDir(), "proto.zip")
	stdout, err := runRootForTest(t, server.URL, "elite-design", "export", "sid-1", "--out", out)
	if err != nil {
		t.Fatalf("export failed: %v", err)
	}
	if !strings.Contains(stdout, "proto.zip") {
		t.Fatalf("output missing exported path: %s", stdout)
	}
	got, readErr := os.ReadFile(out)
	if readErr != nil {
		t.Fatalf("read exported zip: %v", readErr)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("exported content mismatch: %q", got)
	}
}

func TestEliteDesignStatusReportsEditing(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/api/sessions/sid-9" {
			writeJSON(t, w, map[string]any{"id": "sid-9", "status": "running"})
			return
		}
		http.Error(w, "unexpected "+r.URL.Path, http.StatusNotFound)
	}))
	defer server.Close()

	out, err := runRootForTest(t, server.URL, "elite-design", "status", "sid-9")
	if err != nil {
		t.Fatalf("status failed: %v", err)
	}
	if !strings.Contains(out, "编辑中") {
		t.Fatalf("expected editing summary, got: %s", out)
	}
}

func TestEliteDesignPlayCommandsEmitPlaybackUrl(t *testing.T) {
	cases := []struct {
		args     []string
		wantPath string
	}{
		{[]string{"elite-design", "play-modules", "sid-1"}, "/elite-design/sid-1?mode=demo&tab=module&play=1&chat=0&controls=0"},
		{[]string{"elite-design", "play-story", "sid-1"}, "/elite-design/sid-1?mode=demo&tab=story&play=1&chat=0&controls=0"},
		{[]string{"elite-design", "play-story", "sid-1", "us-checkout"}, "/elite-design/sid-1?mode=demo&tab=story&play=1&chat=0&controls=0&stories=us-checkout"},
	}
	for _, tc := range cases {
		out, err := runRootForTest(t, "http://127.0.0.1:0", tc.args...)
		if err != nil {
			t.Fatalf("%v failed: %v", tc.args, err)
		}
		var parsed struct {
			Meta struct {
				UI struct {
					Target      string `json:"target"`
					ResourceURI string `json:"resourceUri"`
					Height      int    `json:"height"`
				} `json:"ui"`
			} `json:"_meta"`
		}
		if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &parsed); err != nil {
			t.Fatalf("%v output not pure JSON: %v\n%s", tc.args, err, out)
		}
		if parsed.Meta.UI.Target != "preview" {
			t.Fatalf("%v target = %q", tc.args, parsed.Meta.UI.Target)
		}
		if parsed.Meta.UI.ResourceURI != tc.wantPath {
			t.Fatalf("%v resourceUri = %q, want %q", tc.args, parsed.Meta.UI.ResourceURI, tc.wantPath)
		}
		if parsed.Meta.UI.Height <= 0 {
			t.Fatalf("%v ui.height = %d, want positive", tc.args, parsed.Meta.UI.Height)
		}
	}
}
