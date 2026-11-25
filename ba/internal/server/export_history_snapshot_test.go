package server

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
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
	os.WriteFile(filepath.Join(history, "run-spec-fields", ".asset-compact.tmp"), []byte("partial"), 0600)
	os.Mkdir(filepath.Join(history, "tool-results"), 0700)
	os.WriteFile(filepath.Join(history, "tool-results", ".asset-compact.tmp"), []byte("partial"), 0600)
	os.Mkdir(filepath.Join(history, "media"), 0700)
	os.WriteFile(filepath.Join(history, "media", ".image-inflight.tmp"), []byte("partial"), 0600)
	os.WriteFile(filepath.Join(history, ".session.jsonl.lock"), []byte("lock"), 0600)
	os.WriteFile(filepath.Join(history, ".storage-compact-abc"), []byte("compact"), 0600)
	os.WriteFile(filepath.Join(history, ".storage-compact-abc.original"), []byte("backup"), 0600)
	os.WriteFile(filepath.Join(history, "window-checkpoint.json"), []byte("{}"), 0600)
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
		base := filepath.Base(member.Name)
		if strings.HasPrefix(base, ".") || base == "window-checkpoint.json" {
			t.Fatalf("export included transient history artifact %q", member.Name)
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

func TestHistoryExportAndReplayCloseLateToolResultReferences(t *testing.T) {
	workspace := t.TempDir()
	meta := filepath.Join(workspace, "s1", ".blade")
	root := filepath.Join(meta, "history")
	if err := os.MkdirAll(filepath.Join(root, "subagents"), 0700); err != nil {
		t.Fatal(err)
	}
	rootLog := filepath.Join(root, "session.jsonl")
	childLog := filepath.Join(root, "subagents", "agent-child.jsonl")
	for _, log := range []string{rootLog, childLog} {
		if err := os.WriteFile(log, nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	files, err := collectExportFiles("s1", ExportSource{Workspace: t.TempDir(), Metadata: meta})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "tool-results"), 0700); err != nil {
		t.Fatal(err)
	}
	var assets []string
	for i, log := range []string{rootLog, childLog} {
		text := strings.Repeat(fmt.Sprintf("tool result %d\n", i), 1000)
		name := fmt.Sprintf("%x.txt", sha256.Sum256([]byte(text)))
		assets = append(assets, name)
		if err := os.WriteFile(filepath.Join(root, "tool-results", name), []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
		record := fmt.Sprintf("{\"kind\":\"message\",\"id\":\"tool\",\"message\":{\"role\":\"tool\",\"content\":\"__FILE__:%s\"}}\n", name)
		if err := os.WriteFile(log, []byte(record), 0600); err != nil {
			t.Fatal(err)
		}
	}
	files, cleanup, err := prepareExportHistory(files)
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	var archive bytes.Buffer
	zipper := zip.NewWriter(&archive)
	for _, file := range files {
		if err := writeExportFileSafe(zipper, file); err != nil {
			t.Fatal(err)
		}
	}
	if err := zipper.Close(); err != nil {
		t.Fatal(err)
	}
	reader, err := zip.NewReader(bytes.NewReader(archive.Bytes()), int64(archive.Len()))
	if err != nil {
		t.Fatal(err)
	}
	imported := t.TempDir()
	sid, _, err := importReplayMaterial(t.Context(), reader, imported, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadHistoryAt(imported, sid)
	if err != nil {
		t.Fatal(err)
	}
	for i, entries := range [][]sessions.Entry{history.Entries, history.Subagents["child"]} {
		if len(entries) == 0 || !bytes.Contains(entries[0].Message, []byte(fmt.Sprintf("tool result %d", i))) {
			t.Fatalf("import did not restore tool result %d", i)
		}
	}
	writer, err := sessions.OpenWriter(imported, sid, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	for name, body := range map[string]string{
		"tool-results/" + assets[0]: "corrupt",
		"tool-results/nested/name":  "invalid path",
		"tool-results/legacy.txt":   "\xff",
	} {
		if err := writer.ImportAsset(name, strings.NewReader(body)); err == nil {
			t.Fatalf("import accepted invalid tool result %q", name)
		}
	}
	if err := os.Remove(filepath.Join(root, "tool-results", assets[1])); err != nil {
		t.Fatal(err)
	}
	if _, _, err := prepareExportHistory(files); err == nil {
		t.Fatal("export accepted a missing child tool result")
	}
}
