//go:build windows

package workspace

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// A user's /root source may live on a different volume/tree from the
// session workspace that owns .share. Keep the source and destination trust
// roots independent while copying; using the source root for both rejects a
// valid share before the copy starts.
func TestSecureShareAcrossDistinctRoots(t *testing.T) {
	sourceRoot := t.TempDir()
	destinationRoot := t.TempDir()
	sourcePath := filepath.Join(sourceRoot, "document.txt")
	if err := os.WriteFile(sourcePath, []byte("shared"), 0o644); err != nil {
		t.Fatal(err)
	}
	destinationDir := filepath.Join(destinationRoot, "nested")
	result, err := secureShare(
		sourceRoot,
		sourcePath,
		destinationRoot,
		destinationDir,
		"published.txt",
		nil,
		nil,
	)
	if err != nil {
		t.Fatalf("secureShare across roots: %v", err)
	}
	if got, err := os.ReadFile(result); err != nil {
		t.Fatalf("read shared result %q: %v", result, err)
	} else if string(got) != "shared" {
		t.Fatalf("shared content = %q, want %q", got, "shared")
	}

	directoryPath := filepath.Join(sourceRoot, "folder")
	if err := os.MkdirAll(filepath.Join(directoryPath, "nested"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(directoryPath, "nested", "value.txt"), []byte("nested"), 0o644); err != nil {
		t.Fatal(err)
	}
	directoryResult, err := secureShare(
		sourceRoot,
		directoryPath,
		destinationRoot,
		destinationDir,
		"published-folder",
		nil,
		nil,
	)
	if err != nil {
		t.Fatalf("directory secureShare across roots: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(directoryResult, "nested", "value.txt")); err != nil {
		t.Fatalf("read nested shared result %q: %v", directoryResult, err)
	} else if string(got) != "nested" {
		t.Fatalf("nested shared content = %q, want %q", got, "nested")
	}
}

func TestWindowsMutationRejectsReplacedPinnedRoot(t *testing.T) {
	root := t.TempDir()
	pinned, err := OpenTrustedRoot(root)
	if err != nil {
		t.Fatal(err)
	}
	defer pinned.Close()
	replaced := root + "-old"
	if err := os.Rename(root, replaced); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(root, 0o755); err != nil {
		t.Fatal(err)
	}
	err = secureWriteFileMode(root, filepath.Join(root, "escape.txt"), bytes.NewReader([]byte("must not write")), true, pinned)
	if err == nil || (!errors.Is(err, ErrOutsideRoot) && !errors.Is(err, os.ErrNotExist)) {
		t.Fatalf("replaced root write err=%v, want fail-closed", err)
	}
	if _, statErr := os.Stat(filepath.Join(root, "escape.txt")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("replacement root was modified: %v", statErr)
	}
	if _, statErr := os.Stat(filepath.Join(replaced, "escape.txt")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("unexpected write under original root: %v", statErr)
	}
}

func TestWindowsRollbackDeletesOnlyItsHandle(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "staging.tmp")
	if err := os.WriteFile(path, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	parent, err := openMutationRoot(root, false)
	if err != nil {
		t.Fatal(err)
	}
	defer parent.Close()
	handle, _, err := openMutationEntry(parent, "staging.tmp", true)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path, path+".moved"); err != nil {
		_ = handle.Close()
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("replacement"), 0o600); err != nil {
		_ = handle.Close()
		t.Fatal(err)
	}
	if err := deleteWindowsHandle(handle); err != nil {
		_ = handle.Close()
		t.Fatal(err)
	}
	if err := handle.Close(); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "replacement" {
		t.Fatalf("replacement content=%q, want replacement", got)
	}
}
