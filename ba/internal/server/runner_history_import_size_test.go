package server

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func writeHistoryImportStage(t *testing.T, workspace, sid string, size int) string {
	t.Helper()
	const name = ".history-import-0123456789abcdef0123456789abcdef.zip"
	file, err := os.Create(filepath.Join(workspace, sid, ".blade", name))
	if err != nil {
		t.Fatal(err)
	}
	archive := zip.NewWriter(file)
	for _, entry := range []struct{ name, body string }{
		{"session.jsonl", "{\"kind\":\"session_header\",\"id\":\"s1\"}\n"},
		{"subagents/agent-a.jsonl", "{\"kind\":\"message\",\"message\":{\"role\":\"assistant\",\"content\":\"child\"}}\n"},
	} {
		part, err := archive.Create(entry.name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = io.WriteString(part, entry.body); err != nil {
			t.Fatal(err)
		}
	}
	part, err := archive.CreateHeader(&zip.FileHeader{Name: "tool-results/payload.txt", Method: zip.Store})
	if err != nil {
		t.Fatal(err)
	}
	chunk := bytes.Repeat([]byte{'x'}, 64<<10)
	for remaining := size; remaining > 0; {
		n := min(remaining, len(chunk))
		if _, err = part.Write(chunk[:n]); err != nil {
			t.Fatal(err)
		}
		remaining -= n
	}
	if err = archive.Close(); err != nil {
		t.Fatal(err)
	}
	if err = file.Close(); err != nil {
		t.Fatal(err)
	}
	return name
}

func TestRunnerImportStaged49MiBUsesSmallRequest(t *testing.T) {
	c, writes := finalizationFixture(t)
	name := writeHistoryImportStage(t, c.Workspace, "s1", 49<<20)
	root := filepath.Join(c.Workspace, "s1", ".blade", "history")
	seed, err := writes.Open(context.Background(), "s1")
	if err != nil {
		t.Fatal(err)
	}
	seed.Close()
	before, err := os.Stat(filepath.Join(root, ".session.jsonl.lock"))
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(map[string]string{"session_id": "s1", "archive": name})
	if len(raw) > 128 {
		t.Fatalf("metadata request = %d bytes", len(raw))
	}
	mux := http.NewServeMux()
	RegisterRunnerHistoryHandlers(mux, writes, c, nil)
	response := httptest.NewRecorder()
	mux.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/internal/runner/history/import", bytes.NewReader(raw)))
	if response.Code != http.StatusOK {
		t.Fatalf("import: %d %s", response.Code, response.Body.String())
	}
	file, err := os.Open(filepath.Join(root, "tool-results", "payload.txt"))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	digest := sha256.New()
	n, err := io.Copy(digest, file)
	if err != nil || n != 49<<20 {
		t.Fatalf("restored asset: %d %v", n, err)
	}
	expected := sha256.New()
	chunk := bytes.Repeat([]byte{'x'}, 1<<20)
	for i := 0; i < 49; i++ {
		expected.Write(chunk)
	}
	if !bytes.Equal(digest.Sum(nil), expected.Sum(nil)) {
		t.Fatal("asset checksum mismatch")
	}
	if _, err = os.Stat(filepath.Join(root, "subagents", "agent-a.jsonl")); err != nil {
		t.Fatal(err)
	}
	after, err := os.Stat(filepath.Join(root, ".session.jsonl.lock"))
	if err != nil || !os.SameFile(before, after) {
		t.Fatal("sidecar changed")
	}
	// The Go operation does not take ownership of deleting the caller's file.
	if err = os.Remove(filepath.Join(c.Workspace, "s1", ".blade", name)); err != nil {
		t.Fatal(err)
	}
	t.Logf("request_bytes=%d restored_asset_bytes=%d sha256=%x", len(raw), n, digest.Sum(nil))
}

func TestRunnerImportSourceFailurePrecedesWriter(t *testing.T) {
	c, writes := finalizationFixture(t)
	root := filepath.Join(c.Workspace, "s1", ".blade", "history", "session.jsonl")
	seed, err := writes.Open(context.Background(), "s1")
	if err != nil {
		t.Fatal(err)
	}
	seed.Close()
	before, err := os.ReadFile(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"../session.jsonl", ".history-import-0123456789abcdef0123456789abcdef.zip"} {
		_, err := importRunnerHistory(context.Background(), writes, c, "s1", name)
		if err == nil {
			t.Fatalf("accepted missing/invalid source %s", name)
		}
	}
	after, _ := os.ReadFile(root)
	if !bytes.Equal(before, after) {
		t.Fatal("history changed before source opened")
	}
}

func TestRunnerImportCancelledBeforeCopy(t *testing.T) {
	c, writes := finalizationFixture(t)
	name := writeHistoryImportStage(t, c.Workspace, "s1", 64)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := importRunnerHistory(ctx, writes, c, "s1", name)
	if err == nil {
		t.Fatal("cancelled import succeeded")
	}
	if _, err = os.Stat(filepath.Join(c.Workspace, "s1", ".blade", "history", "tool-results", "payload.txt")); !os.IsNotExist(err) {
		t.Fatal(fmt.Sprintf("cancelled import wrote asset: %v", err))
	}
}

func TestRunnerImportDoesNotReplaceHeldHistory(t *testing.T) {
	c, writes := finalizationFixture(t)
	name := writeHistoryImportStage(t, c.Workspace, "s1", 64)
	writer, err := writes.Open(context.Background(), "s1")
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	raw, _ := json.Marshal(map[string]string{"session_id": "s1", "archive": name})
	mux := http.NewServeMux()
	RegisterRunnerHistoryHandlers(mux, writes, c, nil)
	response := httptest.NewRecorder()
	mux.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/internal/runner/history/import", bytes.NewReader(raw)))
	if response.Code != http.StatusConflict {
		t.Fatalf("held import: %d %s", response.Code, response.Body.String())
	}
	if _, err = os.Stat(filepath.Join(c.Workspace, "s1", ".blade", "history", "tool-results", "payload.txt")); !os.IsNotExist(err) {
		t.Fatalf("held import wrote asset: %v", err)
	}
	if err = os.Remove(filepath.Join(c.Workspace, "s1", ".blade", name)); err != nil {
		t.Fatal(err)
	}
}

func TestHistoryImportStagesExcludedOnlyFromMetadataExport(t *testing.T) {
	root := t.TempDir()
	const name = ".history-import-0123456789abcdef0123456789abcdef.zip"
	if err := os.WriteFile(filepath.Join(root, name), []byte("stage"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, archive := range []string{"s1/.blade", "s1", "s1/.blade/session-skills"} {
		files, err := walkExportRoot(root, archive, true, archive == "s1", nil)
		if err != nil {
			t.Fatal(err)
		}
		want := 1
		if archive == "s1/.blade" {
			want = 0
		}
		if len(files) != want {
			t.Fatalf("%s files=%d want=%d", archive, len(files), want)
		}
	}
}
