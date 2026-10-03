package sessions

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestPurgeWriterIncompleteLayoutAndCorruptLogRetainLock(t *testing.T) {
	workspace := t.TempDir()
	history := filepath.Join(workspace, "orphan", ".blade", "history")
	if err := os.MkdirAll(history, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(history, "session.jsonl"), []byte("invalid old log"), 0600); err != nil {
		t.Fatal(err)
	}
	writer, err := OpenPurgeWriter(workspace, "orphan")
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	path := filepath.Join(history, ".session.jsonl.lock")
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if other, err := OpenPurgeWriter(workspace, "orphan"); !errors.Is(err, ErrHistoryBusy) {
		if other != nil {
			other.Close()
		}
		t.Fatalf("second purge acquired lock: %v", err)
	}
	if err := writer.ClearContents(false); err != nil {
		t.Fatal(err)
	}
	after, err := os.Stat(path)
	if err != nil || !os.SameFile(before, after) {
		t.Fatalf("lock replaced: %v", err)
	}
	files, err := os.ReadDir(history)
	if err != nil || len(files) != 1 || files[0].Name() != ".session.jsonl.lock" {
		t.Fatalf("purge: %v %v", files, err)
	}
	if _, err := OpenWriter(workspace, "orphan", nil); !errors.Is(err, ErrLegacySessionLayout) {
		t.Fatalf("normal writer layout widened: %v", err)
	}
}

func TestPurgeWriterRejectsSymlinksAndDoesNotCreateMissingSession(t *testing.T) {
	for _, relative := range []string{"orphan", "orphan/.blade", "orphan/.blade/history"} {
		t.Run(relative, func(t *testing.T) {
			workspace, target := t.TempDir(), t.TempDir()
			path := filepath.Join(workspace, relative)
			if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(target, path); err != nil {
				t.Skipf("symlink unavailable: %v", err)
			}
			writer, err := OpenPurgeWriter(workspace, "orphan")
			if writer != nil {
				writer.Close()
			}
			if !errors.Is(err, ErrSymlink) {
				t.Fatalf("symlink accepted: %v", err)
			}
			files, err := os.ReadDir(target)
			if err != nil || len(files) != 0 {
				t.Fatalf("external target touched: %v %v", files, err)
			}
		})
	}
	workspace := t.TempDir()
	if _, err := OpenPurgeWriter(workspace, "missing"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("missing session: %v", err)
	}
	files, _ := os.ReadDir(workspace)
	if len(files) != 0 {
		t.Fatalf("created missing session: %v", files)
	}
}

func TestPurgeWriterRejectsSharedPlatformRoots(t *testing.T) {
	for _, sid := range []string{"users", "Users", ".builtin-skills", ".sandbox-skill-sources"} {
		t.Run(sid, func(t *testing.T) {
			root := t.TempDir()
			path := filepath.Join(root, sid)
			if err := os.Mkdir(path, 0700); err != nil {
				t.Fatal(err)
			}
			if _, err := OpenPurgeWriter(root, sid); !errors.Is(err, ErrPathOutsideRoot) {
				t.Fatalf("platform root accepted: %v", err)
			}
			files, _ := os.ReadDir(path)
			if len(files) != 0 {
				t.Fatalf("platform root modified: %v", files)
			}
		})
	}
}
