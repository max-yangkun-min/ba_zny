package sessions

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

const testImportStageName = ".history-import-0123456789abcdef0123456789abcdef.zip"

func makeImportArchive(t *testing.T, historyRoot string, members map[string]string) string {
	t.Helper()
	name := filepath.Join(filepath.Dir(historyRoot), testImportStageName)
	output, err := os.Create(name)
	if err != nil {
		t.Fatal(err)
	}
	archive := zip.NewWriter(output)
	for name, content := range members {
		part, err := archive.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = io.WriteString(part, content); err != nil {
			t.Fatal(err)
		}
	}
	if err = archive.Close(); err != nil {
		t.Fatal(err)
	}
	if err = output.Close(); err != nil {
		t.Fatal(err)
	}
	return name
}

func TestHistoryImportSourcePinnedAfterCallerUnlinks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("open-file unlink semantics are Unix-specific")
	}
	root := writerTestRoot(t)
	name := makeImportArchive(t, root, map[string]string{"session.jsonl": "{\"kind\":\"session_header\",\"id\":\"s1\"}\n", "tool-results/a.txt": "result"})
	workspace := filepath.Dir(filepath.Dir(filepath.Dir(root)))
	source, err := OpenHistoryImportArchive(workspace, "s1", testImportStageName)
	if err != nil {
		t.Fatal(err)
	}
	defer source.Close()
	// Linux cancellation/transport-loss boundary: the open descriptor owns data.
	if err = os.Remove(name); err != nil {
		t.Fatal(err)
	}
	writer, err := openTestWriter(root, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	if _, err = writer.ImportArchive(context.Background(), source); err != nil {
		t.Fatal(err)
	}
	if raw, err := os.ReadFile(filepath.Join(root, "tool-results", "a.txt")); err != nil || string(raw) != "result" {
		t.Fatalf("asset %q %v", raw, err)
	}
}

func TestHistoryImportRejectsSourceEscapeAndLinks(t *testing.T) {
	root := writerTestRoot(t)
	workspace := filepath.Dir(filepath.Dir(filepath.Dir(root)))
	name := makeImportArchive(t, root, map[string]string{"session.jsonl": ""})
	for _, sourceName := range []string{"../" + testImportStageName, "/tmp/" + testImportStageName, ".history-import-not-a-token.zip"} {
		if source, err := OpenHistoryImportArchive(workspace, "s1", sourceName); err == nil {
			source.Close()
			t.Fatalf("accepted %s", sourceName)
		}
	}
	if source, err := OpenHistoryImportArchive(workspace, "other", testImportStageName); err == nil {
		source.Close()
		t.Fatal("accepted other session stage")
	}
	target := filepath.Join(t.TempDir(), "outside.zip")
	if err := os.Rename(name, target); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, name); err != nil {
		t.Fatal(err)
	}
	if source, err := OpenHistoryImportArchive(workspace, "s1", testImportStageName); err == nil {
		source.Close()
		t.Fatal("accepted linked stage")
	}
}

func TestHistoryImportRejectsInvalidMembers(t *testing.T) {
	for _, name := range []string{"media/../session.jsonl", "media//a", "media/.lock", "../escape", "/absolute", "media\\a", "subagents/../agent-a.jsonl", "subagents/other.jsonl"} {
		t.Run(name, func(t *testing.T) {
			root := writerTestRoot(t)
			path := makeImportArchive(t, root, map[string]string{"session.jsonl": "", name: "bad"})
			source, err := os.Open(path)
			if err != nil {
				t.Fatal(err)
			}
			defer source.Close()
			writer, err := openTestWriter(root, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer writer.Close()
			if _, err = writer.ImportArchive(context.Background(), source); err == nil {
				t.Fatal("accepted invalid member")
			}
		})
	}
}

type failingImportReader struct{ read bool }

func (r *failingImportReader) Read(p []byte) (int, error) {
	if !r.read {
		r.read = true
		return copy(p, "partial"), nil
	}
	return 0, io.ErrUnexpectedEOF
}

func TestHistoryImportCopyErrorPreservesDestination(t *testing.T) {
	root := writerTestRoot(t)
	writer, err := openTestWriter(root, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	if err = writer.ImportAsset("tool-results/a", strings.NewReader("old")); err != nil {
		t.Fatal(err)
	}
	if err = writer.ImportAsset("tool-results/a", &failingImportReader{}); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("copy error %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(root, "tool-results", "a"))
	if err != nil || !bytes.Equal(raw, []byte("old")) {
		t.Fatalf("destination %q %v", raw, err)
	}
	entries, err := os.ReadDir(filepath.Join(root, "tool-results"))
	if err != nil || len(entries) != 1 {
		t.Fatalf("leaked temp: %v %v", entries, err)
	}
}

func TestHistoryImportCancellationKeepsExistingAsset(t *testing.T) {
	root := writerTestRoot(t)
	writer, err := openTestWriter(root, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	if err = writer.ImportAsset("media/a", strings.NewReader("old")); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	err = writer.ImportAsset("media/a", importContextReader{ctx: ctx, source: strings.NewReader("new")})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("cancel error %v", err)
	}
	raw, _ := os.ReadFile(filepath.Join(root, "media", "a"))
	if string(raw) != "old" {
		t.Fatalf("cancelled copy replaced %q", raw)
	}
}
