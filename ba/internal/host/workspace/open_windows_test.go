//go:build windows

package workspace

import (
	"io"
	"os"
	"path/filepath"
	"testing"
)

// A pinned root is the authority for every descendant lookup. Replacing the
// root pathname after it has been pinned must not make a read follow the new
// directory. The test intentionally replaces the root itself: a root handle
// does not (and cannot) pin descendants that are independently renamed.
func TestWindowsReadWalkUsesPinnedRootHandle(t *testing.T) {
	root := t.TempDir()
	nested := filepath.Join(root, "nested")
	if err := os.Mkdir(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nested, "value.txt"), []byte("original"), 0o600); err != nil {
		t.Fatal(err)
	}

	// OpenTrustedRoot returns a handle to the directory object, not merely its
	// pathname. Rename that object away and install a different tree at the old
	// pathname before issuing the read.
	pinned, err := OpenTrustedRoot(root)
	if err != nil {
		t.Fatal(err)
	}
	defer pinned.Close()
	replaced := root + ".old"
	if err := os.Rename(root, replaced); err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(replaced)
	if err := os.MkdirAll(filepath.Join(root, "nested"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "nested", "value.txt"), []byte("replacement"), 0o600); err != nil {
		t.Fatal(err)
	}

	file, err := openRegularNoFollow(root, filepath.Join(root, "nested", "value.txt"), pinned)
	if err != nil {
		t.Fatalf("open descendant through replaced root: %v", err)
	}
	data, err := io.ReadAll(file)
	_ = file.Close()
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "original" {
		t.Fatalf("read content=%q, want pinned root content", data)
	}

	directory, err := openDirectoryNoFollow(root, filepath.Join(root, "nested"), pinned)
	if err != nil {
		t.Fatalf("open directory through replaced root: %v", err)
	}
	entries, err := readDirectoryInfos(directory)
	_ = directory.Close()
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "value.txt" {
		t.Fatalf("directory entries=%v, want pinned descendant", entries)
	}
}
