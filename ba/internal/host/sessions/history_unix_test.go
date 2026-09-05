//go:build !windows

package sessions

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func TestReadSafeRejectsFIFO(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "history"), 0o755); err != nil {
		t.Fatal(err)
	}
	fifo := filepath.Join(root, "history", "session.jsonl")
	if err := unix.Mkfifo(fifo, 0o600); err != nil {
		t.Skipf("fifo unavailable: %v", err)
	}
	if _, err := ReadSafe(root, "history/session.jsonl"); !errors.Is(err, ErrNotRegular) {
		t.Fatalf("err=%v", err)
	}
}

func TestReadHistoryRejectsSubagentsFIFO(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "session.jsonl"), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := unix.Mkfifo(filepath.Join(root, "subagents"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadHistory(root); !errors.Is(err, ErrNotRegular) {
		t.Fatalf("err=%v", err)
	}
}
