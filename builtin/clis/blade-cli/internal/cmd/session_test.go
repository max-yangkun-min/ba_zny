package cmd

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCopyFileDeduplicatesOutputPath(t *testing.T) {
	tmp := t.TempDir()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(tmp); err != nil {
		t.Fatal(err)
	}
	tmp, err = os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(wd); err != nil {
			t.Fatalf("restore working directory: %v", err)
		}
	})
	if err := os.WriteFile("report.txt", []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/sessions/session-1/files/dir/report.txt" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		_, _ = io.WriteString(w, "new")
	}))
	defer server.Close()

	out, err := runRootForTest(t, server.URL, "session", "copy-file", "session-1", "dir/report.txt")
	if err != nil {
		t.Fatal(err)
	}
	wantPath := filepath.Join(tmp, "report_1.txt")
	if !strings.Contains(out, "copied to: "+wantPath) {
		t.Fatalf("output = %q, want path %q", out, wantPath)
	}
	got, err := os.ReadFile(wantPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "new" {
		t.Fatalf("file content = %q, want new", got)
	}
}

func runRootForTest(t *testing.T, apiURL string, args ...string) (string, error) {
	t.Helper()
	t.Setenv("BLADE_API_URL", apiURL)
	t.Setenv("BLADE_API_TOKEN", "test-token")
	flagJSON = false
	flagJQ = ""
	flagAPIURL = ""
	flagAPITok = ""

	oldStdout := os.Stdout
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	os.Stdout = w
	defer func() {
		os.Stdout = oldStdout
	}()

	root := NewRoot()
	root.SetArgs(args)
	execErr := root.Execute()
	if closeErr := w.Close(); closeErr != nil {
		t.Fatal(closeErr)
	}
	body, readErr := io.ReadAll(r)
	if readErr != nil {
		t.Fatal(readErr)
	}
	return string(body), execErr
}

func writeJSON(t *testing.T, w http.ResponseWriter, v any) {
	t.Helper()
	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(v); err != nil {
		t.Fatal(err)
	}
}
