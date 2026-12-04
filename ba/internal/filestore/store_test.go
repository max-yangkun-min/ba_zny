package filestore

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestResolveRejectsEscapes(t *testing.T) {
	root := t.TempDir()
	cases := []string{
		"", "   ", "../other", "a/../../b", "/etc/passwd/../..",
		"dir/../../../etc/passwd", "\\..\\..\\windows", "a\x00b",
	}
	for _, logical := range cases {
		t.Run(logical, func(t *testing.T) {
			if _, err := Resolve(root, logical); !errors.Is(err, ErrForbidden) && CodeOf(err) != CodeInvalid {
				t.Fatalf("Resolve(%q) = %v, want forbidden or invalid", logical, err)
			}
		})
	}
}

func TestResolveKeepsSubdirectories(t *testing.T) {
	root := t.TempDir()
	full, err := Resolve(root, "reports//q3.xlsx")
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	want := filepath.Join(root, "reports", "q3.xlsx")
	if full != want {
		t.Fatalf("Resolve = %q, want %q", full, want)
	}
	if got := Logical(root, full); got != "/reports/q3.xlsx" {
		t.Fatalf("Logical = %q", got)
	}
}

func TestResolveRequiresAbsoluteRoot(t *testing.T) {
	if _, err := Resolve("relative/root", "a.txt"); CodeOf(err) != CodeInvalid {
		t.Fatalf("relative root = %v, want invalid", err)
	}
}

func TestStoreReadReportsMissingAsNotFound(t *testing.T) {
	store, err := NewStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Read(t.Context(), "/missing.txt", 0); CodeOf(err) != CodeNotFound {
		t.Fatalf("Read missing = %v, want not_found", err)
	}
	info, err := store.Stat(t.Context(), "/missing.txt")
	if err != nil {
		t.Fatalf("Stat missing returned an error: %v", err)
	}
	if info.Exists {
		t.Fatal("Stat reported a missing file as existing")
	}
}

func TestStoreReadRefusesOversizedFile(t *testing.T) {
	root := t.TempDir()
	store, _ := NewStore(root)
	if _, err := store.Write(t.Context(), "/big.txt", []byte(strings.Repeat("x", 100)), ""); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Read(t.Context(), "/big.txt", 50); CodeOf(err) != CodeTooLarge {
		t.Fatalf("Read oversized = %v, want too_large", err)
	}
}

func TestStoreWriteIsAtomicAndCreatesParents(t *testing.T) {
	root := t.TempDir()
	store, _ := NewStore(root)
	info, err := store.Write(t.Context(), "/a/b/c.txt", []byte("hello"), "")
	if err != nil {
		t.Fatalf("Write: %v", err)
	}
	if !info.Exists || info.Size != 5 {
		t.Fatalf("Write info = %+v", info)
	}
	entries, err := os.ReadDir(filepath.Join(root, "a", "b"))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".tmp") {
			t.Fatalf("temporary file was left behind: %s", entry.Name())
		}
	}
	data, err := store.Read(t.Context(), "/a/b/c.txt", 0)
	if err != nil || string(data) != "hello" {
		t.Fatalf("Read after write = %q, %v", data, err)
	}
}

func TestStoreVersionMovesOnRewrite(t *testing.T) {
	store, _ := NewStore(t.TempDir())
	first, err := store.Write(t.Context(), "/v.txt", []byte("one"), "")
	if err != nil {
		t.Fatal(err)
	}
	second, err := store.Write(t.Context(), "/v.txt", []byte("two"), "")
	if err != nil {
		t.Fatal(err)
	}
	if first.Version == second.Version {
		t.Fatalf("version did not change across a rewrite: %q", first.Version)
	}
}

func TestStoreListSortsAndSkipsDirectoriesAsFiles(t *testing.T) {
	store, _ := NewStore(t.TempDir())
	for _, name := range []string{"/b.txt", "/a.txt"} {
		if _, err := store.Write(t.Context(), name, []byte("x"), ""); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := store.Write(t.Context(), "/dir/inner.txt", []byte("x"), ""); err != nil {
		t.Fatal(err)
	}
	entries, err := store.List(t.Context(), "/")
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 3 {
		t.Fatalf("List returned %d entries: %+v", len(entries), entries)
	}
	if entries[0].Name != "a.txt" || entries[1].Name != "b.txt" || entries[2].Name != "dir" {
		t.Fatalf("List order = %+v", entries)
	}
	if !entries[2].IsDir {
		t.Fatal("directory entry was not reported as a directory")
	}
}

func TestStoreRemoveRefusesDirectories(t *testing.T) {
	store, _ := NewStore(t.TempDir())
	if _, err := store.Write(t.Context(), "/dir/inner.txt", []byte("x"), ""); err != nil {
		t.Fatal(err)
	}
	if err := store.Remove(t.Context(), "/dir"); CodeOf(err) != CodeInvalid {
		t.Fatalf("Remove directory = %v, want invalid", err)
	}
}

func TestStoreWriteCompareAndSet(t *testing.T) {
	store, _ := NewStore(t.TempDir())
	first, err := store.Write(t.Context(), "/c.txt", []byte("one"), "")
	if err != nil {
		t.Fatal(err)
	}
	// A stale version loses: the lite and sandbox runtimes share one root, so an
	// unconditional overwrite would discard work the other side just wrote.
	if _, err := store.Write(t.Context(), "/c.txt", []byte("two"), first.Version+"x"); CodeOf(err) != CodeConflict {
		t.Fatalf("stale write = %v, want conflict", err)
	}
	data, _ := store.Read(t.Context(), "/c.txt", 0)
	if string(data) != "one" {
		t.Fatalf("rejected write changed the file: %q", data)
	}
	second, err := store.Write(t.Context(), "/c.txt", []byte("two"), first.Version)
	if err != nil {
		t.Fatalf("write with the current version: %v", err)
	}
	if second.Version == first.Version {
		t.Fatal("version did not move after a successful write")
	}
}

func TestStoreWriteWithoutVersionOverwrites(t *testing.T) {
	store, _ := NewStore(t.TempDir())
	if _, err := store.Write(t.Context(), "/u.txt", []byte("one"), ""); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Write(t.Context(), "/u.txt", []byte("two"), ""); err != nil {
		t.Fatalf("unconditional write: %v", err)
	}
	data, _ := store.Read(t.Context(), "/u.txt", 0)
	if string(data) != "two" {
		t.Fatalf("content = %q", data)
	}
}
