package cmd

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRelativeTime(t *testing.T) {
	now := time.Now()
	cases := []struct {
		name string
		at   time.Time
		want string
	}{
		{name: "just now", at: now.Add(-30 * time.Second), want: "just now"},
		{name: "minutes", at: now.Add(-5 * time.Minute), want: "5 minutes ago"},
		{name: "hours", at: now.Add(-3 * time.Hour), want: "3 hours ago"},
		{name: "days", at: now.Add(-48 * time.Hour), want: "2 days ago"},
		{name: "date", at: time.Date(2026, 1, 2, 0, 0, 0, 0, time.UTC), want: "2026-01-02"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := relativeTime(tc.at); got != tc.want {
				t.Fatalf("relativeTime() = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestFilterSessionsByDate(t *testing.T) {
	items := []sessionItem{
		{ID: "old", UpdatedAt: "2026-05-20T12:00:00Z"},
		{ID: "hit", UpdatedAt: "2026-05-25T23:00:00Z"},
		{ID: "new", UpdatedAt: "2026-05-26T00:00:00Z"},
	}
	got, err := filterSessionsByDate(items, "2026-05-25", "2026-05-25")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].ID != "hit" {
		t.Fatalf("filtered = %#v, want only hit", got)
	}
}

func TestSessionListDateFilterRaisesLimit(t *testing.T) {
	var gotLimit string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/sessions" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		gotLimit = r.URL.Query().Get("limit")
		writeJSON(t, w, sessionListResp{
			Total: 2,
			Items: []sessionItem{
				{ID: "aaaaaaaa", Intent: "keep", Status: "done", UpdatedAt: "2026-05-25T10:00:00Z"},
				{ID: "bbbbbbbb", Intent: "drop", Status: "done", UpdatedAt: "2026-05-20T10:00:00Z"},
			},
		})
	}))
	defer server.Close()

	out, err := runRootForTest(t, server.URL, "session", "list", "--from", "2026-05-25", "--to", "2026-05-25")
	if err != nil {
		t.Fatal(err)
	}
	if gotLimit != "200" {
		t.Fatalf("limit = %q, want 200", gotLimit)
	}
	if !strings.Contains(out, "aaaaaaaa") || strings.Contains(out, "bbbbbbbb") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}

func TestFindFilesInSessionsMatchesGlobInOrder(t *testing.T) {
	cli := &fakeGetter{
		files: map[string][]fileEntry{
			"/api/sessions/s1/ls/": {
				{Name: "deck.pptx", Path: "deck.pptx"},
				{Name: "notes.txt", Path: "notes.txt"},
			},
			"/api/sessions/s2/ls/": {
				{Name: "report.pptx", Path: "nested/report.pptx"},
			},
		},
	}
	resp, err := findFilesInSessions(cli, []sessionItem{
		{ID: "s1", Intent: "first"},
		{ID: "s2", Intent: "second"},
	}, "*.pptx")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(cli.calls, ",") != "/api/sessions/s1/ls/,/api/sessions/s2/ls/" {
		t.Fatalf("calls = %#v", cli.calls)
	}
	if resp.Total != 2 || resp.Items[0].Path != "deck.pptx" || resp.Items[1].Path != "nested/report.pptx" {
		t.Fatalf("resp = %#v", resp)
	}
}

func TestFindFilesInSessionsRecursesIntoSubdirs(t *testing.T) {
	cli := &fakeGetter{
		files: map[string][]fileEntry{
			"/api/sessions/s1/ls/": {
				{Name: "output", Path: "output", IsDir: true},
				{Name: "readme.md", Path: "readme.md"},
			},
			"/api/sessions/s1/ls/output": {
				{Name: "report.pptx", Path: "output/report.pptx"},
			},
		},
	}
	resp, err := findFilesInSessions(cli, []sessionItem{{ID: "s1", Intent: "demo"}}, "*.pptx")
	if err != nil {
		t.Fatal(err)
	}
	if resp.Total != 1 || resp.Items[0].Path != "output/report.pptx" {
		t.Fatalf("resp = %#v", resp)
	}
}

func TestSessionListAppliesUserLimitAfterDateFilter(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, sessionListResp{
			Total: 3,
			Items: []sessionItem{
				{ID: "aaaaaaaa", Intent: "first", UpdatedAt: "2026-05-25T10:00:00Z"},
				{ID: "bbbbbbbb", Intent: "second", UpdatedAt: "2026-05-25T11:00:00Z"},
				{ID: "cccccccc", Intent: "third", UpdatedAt: "2026-05-25T12:00:00Z"},
			},
		})
	}))
	defer server.Close()

	out, err := runRootForTest(t, server.URL, "session", "list", "--from", "2026-05-25", "--to", "2026-05-25", "--limit", "2")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "aaaaaaaa") || !strings.Contains(out, "bbbbbbbb") {
		t.Fatalf("expected first two items, got:\n%s", out)
	}
	if strings.Contains(out, "cccccccc") {
		t.Fatalf("user --limit 2 should drop the 3rd item, got:\n%s", out)
	}
}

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

type fakeGetter struct {
	files map[string][]fileEntry
	calls []string
}

func (f *fakeGetter) Get(path string, query map[string]string, out any) error {
	f.calls = append(f.calls, path)
	entries, ok := f.files[path]
	if !ok {
		return fmt.Errorf("unexpected path %s", path)
	}
	ptr, ok := out.(*[]fileEntry)
	if !ok {
		return fmt.Errorf("unexpected output type %T", out)
	}
	*ptr = entries
	return nil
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
