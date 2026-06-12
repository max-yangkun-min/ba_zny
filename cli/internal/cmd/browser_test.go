package cmd

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/so2liu/blade-agent/cli/internal/client"
)

func browserServer(t *testing.T, handler http.HandlerFunc) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	return server
}

func runBrowserForTest(t *testing.T, apiURL string, args ...string) (string, error) {
	t.Helper()
	t.Setenv(envSessionID, "sess-1")
	return runRootForTest(t, apiURL, args...)
}

func TestBrowserStatusOffline(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/browser/status" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		if got := r.URL.Query().Get("session_id"); got != "sess-1" {
			t.Fatalf("session_id = %q", got)
		}
		writeJSON(t, w, map[string]any{"online": false, "clients": []any{}, "bound_tab": nil})
	})

	out, err := runBrowserForTest(t, server.URL, "browser", "status")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "未连接") || !strings.Contains(out, "API key") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}

func TestBrowserStatusBound(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, map[string]any{
			"online":    true,
			"clients":   []map[string]any{{"client_id": "ext-1", "connected_at": "2026-06-12T00:00:00Z"}},
			"bound_tab": map[string]any{"tab_id": 7, "client_id": "ext-1"},
		})
	})

	out, err := runBrowserForTest(t, server.URL, "browser", "status")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "已连接") || !strings.Contains(out, "tab 7") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}

func TestBrowserOpenSendsCommand(t *testing.T) {
	var got browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/browser/command" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, map[string]any{"ok": true, "data": map[string]any{"tab_id": 42}})
	})

	out, err := runBrowserForTest(t, server.URL, "browser", "open", "https://example.com")
	if err != nil {
		t.Fatal(err)
	}
	if got.Action != "open" || got.SessionID != "sess-1" || got.Args["url"] != "https://example.com" {
		t.Fatalf("request = %#v", got)
	}
	if !strings.Contains(out, "已打开") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}

func TestBrowserReadRendersPageContent(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, map[string]any{
			"ok":   true,
			"data": map[string]any{"pageContent": "button \"提交\" [ref_3]"},
		})
	})

	out, err := runBrowserForTest(t, server.URL, "browser", "read")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "ref_3") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}

func TestBrowserClickRequiresRefOrXY(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("should not reach server")
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "click")
	if err == nil {
		t.Fatal("expected error")
	}
	if ExitCodeFor(err) != 2 {
		t.Fatalf("exit code = %d, want 2", ExitCodeFor(err))
	}
}

func TestBrowserToolErrorMapsToInputError(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, map[string]any{"ok": false, "error": "Element ref_9 not found"})
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "click", "--ref", "ref_9")
	if err == nil {
		t.Fatal("expected error")
	}
	if !strings.Contains(err.Error(), "ref_9") {
		t.Fatalf("error = %v", err)
	}
	if ExitCodeFor(err) != 2 {
		t.Fatalf("exit code = %d, want 2", ExitCodeFor(err))
	}
}

func TestBrowserOfflineMapsToServerError(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"detail": {"code": "extension_offline", "message": "插件未连接"}}`))
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "navigate", "https://example.com")
	if err == nil {
		t.Fatal("expected error")
	}
	typed := client.AsTypedError(err)
	if typed == nil || ExitCodeFor(err) != 5 {
		t.Fatalf("exit code = %d, want 5 (err=%v)", ExitCodeFor(err), err)
	}
}

func TestBrowserScreenshotWritesFile(t *testing.T) {
	payload := base64.StdEncoding.EncodeToString([]byte("fake-png-bytes"))
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, map[string]any{
			"ok":   true,
			"data": map[string]any{"image": payload, "format": "png"},
		})
	})

	dir := t.TempDir()
	outPath := filepath.Join(dir, "shot.png")
	out, err := runBrowserForTest(t, server.URL, "browser", "screenshot", "-o", outPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, outPath) {
		t.Fatalf("unexpected output:\n%s", out)
	}
	raw, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) != "fake-png-bytes" {
		t.Fatalf("file content = %q", raw)
	}
}

func TestBrowserWaitRejectsNonPositive(t *testing.T) {
	_, err := runBrowserForTest(t, "http://127.0.0.1:1", "browser", "wait", "abc")
	if err == nil || ExitCodeFor(err) != 2 {
		t.Fatalf("expected input error, got %v", err)
	}
}

func TestBrowserMissingSessionID(t *testing.T) {
	t.Setenv("BLADE_API_URL", "http://127.0.0.1:1")
	t.Setenv("BLADE_API_TOKEN", "test-token")
	t.Setenv(envSessionID, "")
	flagJSON = false
	flagJQ = ""
	flagAPIURL = ""
	flagAPITok = ""
	root := NewRoot()
	root.SetArgs([]string{"browser", "read"})
	err := root.Execute()
	if err == nil || ExitCodeFor(err) != 2 {
		t.Fatalf("expected input error, got %v", err)
	}
}
