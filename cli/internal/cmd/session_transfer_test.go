package cmd

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/so2liu/blade-agent/cli/internal/client"
)

type treeGetter struct {
	entries map[string][]fileEntry
	calls   []string
}

func (getter *treeGetter) Get(path string, _ map[string]string, out any) error {
	getter.calls = append(getter.calls, path)
	target := out.(*[]fileEntry)
	*target = append(*target, getter.entries[path]...)
	return nil
}

func TestCollectSessionTreeSortsAndHonorsLevel(t *testing.T) {
	getter := &treeGetter{entries: map[string][]fileEntry{
		"/api/sessions/s1/ls/": {
			{Name: "z.txt", Path: "z.txt"},
			{Name: "output", Path: "output", IsDir: true},
		},
		"/api/sessions/s1/ls/output": {
			{Name: "nested", Path: "output/nested", IsDir: true},
			{Name: "a.txt", Path: "output/a.txt"},
		},
		"/api/sessions/s1/ls/output/nested": {
			{Name: "deep.txt", Path: "output/nested/deep.txt"},
		},
	}}
	entries, err := collectSessionTree(getter, "s1", "", 2)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 4 {
		t.Fatalf("entries = %#v", entries)
	}
	if strings.Join(getter.calls, ",") != "/api/sessions/s1/ls/,/api/sessions/s1/ls/output" {
		t.Fatalf("calls = %#v", getter.calls)
	}
	if entries[0].Name != "output" || entries[1].Name != "nested" || entries[2].Name != "a.txt" {
		t.Fatalf("order = %#v", entries)
	}
}

func TestRenderSessionTree(t *testing.T) {
	output := renderSessionTree([]fileEntry{
		{Name: "output", Path: "output", IsDir: true},
		{Name: "nested", Path: "output/nested", IsDir: true},
		{Name: "deep.txt", Path: "output/nested/deep.txt"},
		{Name: "readme.md", Path: "readme.md"},
	})
	expected := ".\n├── output/\n│   └── nested/\n│       └── deep.txt\n└── readme.md\n"
	if output != expected {
		t.Fatalf("tree:\n%s\nwant:\n%s", output, expected)
	}
}

func TestDownloadToFileRemovesTemporaryFileOnFailure(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "failed", http.StatusInternalServerError)
	}))
	defer server.Close()
	api, err := client.NewWith(server.URL, "test-token")
	if err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(t.TempDir(), "output.zip")
	if err := downloadToFile(api, "/download", target); err == nil {
		t.Fatal("expected download error")
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Fatalf("target must not exist after failed download: %v", err)
	}
	temporary, err := filepath.Glob(filepath.Join(filepath.Dir(target), ".*.tmp"))
	if err != nil {
		t.Fatal(err)
	}
	if len(temporary) != 0 {
		t.Fatalf("temporary files remain: %v", temporary)
	}
}
