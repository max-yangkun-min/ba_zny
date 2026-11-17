package server

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func TestHistoryExportPinsJournalAndClosesLateBlobReferences(t *testing.T) {
	workspace := t.TempDir()
	meta := t.TempDir()
	history := filepath.Join(meta, "history")
	os.MkdirAll(history, 0700)
	journal := filepath.Join(history, "session.jsonl")
	os.WriteFile(journal, []byte("{\"kind\":\"session_header\"}\n"), 0600)
	os.Mkdir(filepath.Join(history, "run-spec-fields"), 0700)
	os.WriteFile(filepath.Join(history, "run-spec-fields", ".image-inflight.tmp"), []byte("partial"), 0600)
	files, err := collectExportFiles("s1", ExportSource{Workspace: workspace, Metadata: meta})
	if err != nil {
		t.Fatal(err)
	}
	// A writer commits a new immutable field after directory enumeration.
	raw := []byte(`"late frozen prompt"`)
	sum := sha256.Sum256(raw)
	digest := hex.EncodeToString(sum[:])
	os.Mkdir(filepath.Join(history, "run-spec-fields"), 0700)
	os.WriteFile(filepath.Join(history, "run-spec-fields", digest+".json"), raw, 0600)
	record, _ := json.Marshal(map[string]any{
		"kind": "run_start", "run_spec": map[string]any{"model": "frozen"},
		"run_spec_fields": map[string]any{"version": 1, "fields": map[string]string{"system_prompt": digest}},
	})
	file, _ := os.OpenFile(journal, os.O_APPEND|os.O_WRONLY, 0600)
	file.Write(append(record, '\n'))
	file.Close()
	files, cleanup, err := prepareExportHistory(files)
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	file, _ = os.OpenFile(journal, os.O_APPEND|os.O_WRONLY, 0600)
	file.WriteString("{\"kind\":\"run_start\",\"run_spec\":{\"model\":\"not-in-snapshot\"}}\n")
	file.Close()
	var archive bytes.Buffer
	writer := zip.NewWriter(&archive)
	for _, item := range files {
		if err := writeExportFileSafe(writer, item); err != nil {
			t.Fatal(err)
		}
	}
	writer.Close()
	reader, _ := zip.NewReader(bytes.NewReader(archive.Bytes()), int64(archive.Len()))
	found := false
	for _, member := range reader.File {
		if filepath.Base(member.Name) == ".image-inflight.tmp" {
			t.Fatal("export included an unpublished blob temporary file")
		}
		input, _ := member.Open()
		data, _ := io.ReadAll(input)
		input.Close()
		if member.Name == "s1/.blade/history/session.jsonl" && bytes.Contains(data, []byte("not-in-snapshot")) {
			t.Fatal("export included a later reference")
		}
		if member.Name == "s1/.blade/history/run-spec-fields/"+digest+".json" {
			found = bytes.Equal(data, raw)
		}
	}
	if !found {
		t.Fatal("export omitted the late enumerated reference closure")
	}
	os.Remove(filepath.Join(history, "run-spec-fields", digest+".json"))
	if _, _, err := prepareExportHistory(files); err == nil {
		t.Fatal("export accepted a missing required frozen field")
	}
}
