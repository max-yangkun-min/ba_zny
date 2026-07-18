package cmd

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
	"testing"

	"github.com/so2liu/blade-agent/cli/internal/artifact"
)

func runRootWithoutAPIForTest(t *testing.T, args ...string) (string, error) {
	t.Helper()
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
	defer func() { os.Stdout = oldStdout }()
	root := NewRoot()
	root.SetArgs(args)
	execErr := root.Execute()
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(r)
	if err != nil {
		t.Fatal(err)
	}
	return string(body), execErr
}

func TestFileCommandsDoNotRequireAPIConfig(t *testing.T) {
	workspace := t.TempDir()
	old, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(workspace); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(old) })
	t.Setenv("BLADE_API_URL", "")
	t.Setenv("BLADE_API_TOKEN", "")
	if err := os.WriteFile("notes.txt", []byte("alpha\nERROR timeout\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	out, err := runRootWithoutAPIForTest(t, "file", "query", "notes.txt", "--keywords", "ERROR")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "ERROR") || !strings.Contains(out, "1") {
		t.Fatalf("unexpected output: %s", out)
	}
}

func TestPreviewKind(t *testing.T) {
	tests := map[string]string{
		"report.pdf":  "pdf",
		"slides.pptx": "office",
		"sheet.xlsx":  "office",
		"page.html":   "html",
	}
	for path, want := range tests {
		got, err := previewKind(path, "auto")
		if err != nil || got != want {
			t.Fatalf("previewKind(%q) = %q, %v; want %q", path, got, err, want)
		}
	}
	if _, err := previewKind("notes.md", "auto"); err == nil {
		t.Fatal("previewKind should reject unsupported files")
	}
}

func TestFileQueryRequiresExactlyOneMode(t *testing.T) {
	workspace := t.TempDir()
	old, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(workspace); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(old) })
	if err := os.WriteFile("notes.txt", []byte("alpha"), 0o644); err != nil {
		t.Fatal(err)
	}

	_, err = runRootWithoutAPIForTest(t, "file", "query", "notes.txt")
	if err == nil || !strings.Contains(err.Error(), "查询方式") {
		t.Fatalf("error = %v", err)
	}
}

func TestRenderSQLRowsUsesCompactJSON(t *testing.T) {
	result := artifact.QueryResult{
		FilePath:     "data.csv",
		DetectedType: artifact.TypeCSV,
		Mode:         "sql",
		ReturnedRows: 1,
		Rows:         []map[string]any{{"payload": "value", "status": "ok"}},
	}

	output := renderFileQuery(result)
	if !strings.Contains(output, "\n[{\"payload\":\"value\",\"status\":\"ok\"}]\n") {
		t.Fatalf("SQL rows should use compact JSON: %q", output)
	}
}

func TestRenderFilterUsesCompactJSON(t *testing.T) {
	result := artifact.QueryResult{
		FilePath:     "data.json",
		DetectedType: artifact.TypeJSON,
		Mode:         "filter",
		Result:       []any{1, 2, 3},
	}

	output := renderFileQuery(result)
	if !strings.Contains(output, "\n[1,2,3]\n") {
		t.Fatalf("filter result should use compact JSON: %q", output)
	}
}

func TestRenderMaterializedFilterShowsContinuationPath(t *testing.T) {
	inline := false
	result := artifact.QueryResult{
		FilePath: "data.json", DetectedType: artifact.TypeJSON, Mode: "filter",
		Inline: &inline, ItemCount: 3, ResultFile: "data/query_results/result.json",
		ResultShape: "array<object>", Preview: `[{"name":"机场"}]`, RetryHint: "一次性投影所需字段",
	}
	output := renderFileQuery(result)
	if !strings.Contains(output, "data/query_results/result.json") || !strings.Contains(output, "一次性投影") {
		t.Fatalf("unexpected materialized output: %q", output)
	}
}

func TestFileInspectJSONUsesCompactBoundedOutput(t *testing.T) {
	workspace := t.TempDir()
	old, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(workspace); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(old) })
	headers := make([]string, 40)
	values := make([]string, 40)
	for index := range headers {
		headers[index] = strings.Repeat("列", 160) + fmt.Sprintf("%02d", index)
		values[index] = "value"
	}
	content := strings.Join(headers, ",") + "\n" + strings.Join(values, ",") + "\n"
	if err := os.WriteFile("wide.csv", []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}

	output, err := runRootWithoutAPIForTest(t, "file", "inspect", "wide.csv", "--json")
	if err != nil {
		t.Fatal(err)
	}
	if len(output) > 7_001 {
		t.Fatalf("inspect JSON has %d bytes, want <= 7001", len(output))
	}
	var decoded artifact.Summary
	if err := json.Unmarshal([]byte(output), &decoded); err != nil {
		t.Fatalf("invalid compact JSON: %v", err)
	}
}
