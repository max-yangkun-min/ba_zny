//go:build !windows

package workspace

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func TestMutationStagingCleanupReclaimsRoot(t *testing.T) {
	parentPath := t.TempDir()
	parent, err := os.Open(parentPath)
	if err != nil {
		t.Fatal(err)
	}
	defer parent.Close()

	staging, err := newMutationStaging(parent, "blade-cleanup-race")
	if err != nil {
		t.Fatal(err)
	}
	stagingPath := filepath.Join(parentPath, staging.name)
	staging.cleanup("")
	if _, err := os.Stat(stagingPath); !os.IsNotExist(err) {
		t.Fatalf("staging root remains after descriptor cleanup: err=%v", err)
	}
}

// A same-UID writer may replace a staging name before cleanup. The inode
// identity check must leave that replacement untouched, while still closing
// the original descriptor.
func TestMutationStagingCleanupDoesNotDeleteReplacement(t *testing.T) {
	parentPath := t.TempDir()
	parent, err := os.Open(parentPath)
	if err != nil {
		t.Fatal(err)
	}
	defer parent.Close()

	staging, err := newMutationStaging(parent, "blade-cleanup-race")
	if err != nil {
		t.Fatal(err)
	}
	stagingPath := filepath.Join(parentPath, staging.name)
	if err := os.Remove(stagingPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(stagingPath, 0o700); err != nil {
		t.Fatal(err)
	}

	staging.cleanup("")
	if info, err := os.Stat(stagingPath); err != nil || !info.IsDir() {
		t.Fatalf("replacement staging root was removed: info=%v err=%v", info, err)
	}
}

// The directory may be replaced after the initial fstatat snapshot. The
// recursive remover must pin the opened child and refuse to walk the
// replacement tree.
func TestRemoveMutationDirectoryDoesNotDeleteReplacement(t *testing.T) {
	parentPath := t.TempDir()
	parent, err := os.Open(parentPath)
	if err != nil {
		t.Fatal(err)
	}
	defer parent.Close()

	targetPath := filepath.Join(parentPath, "target")
	if err := os.Mkdir(targetPath, 0o700); err != nil {
		t.Fatal(err)
	}
	expected, err := mutationStatAt(parent, "target")
	if err != nil {
		t.Fatal(err)
	}
	// Keep the original inode linked under a second name while installing the
	// replacement.  Otherwise a filesystem is allowed to reuse the just-freed
	// inode number and make a real replacement look identical to the snapshot.
	originalPath := filepath.Join(parentPath, "target-original")
	if err := os.Rename(targetPath, originalPath); err != nil {
		t.Fatal(err)
	}
	replacementSource := filepath.Join(parentPath, "target-replacement")
	if err := os.Mkdir(replacementSource, 0o700); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(replacementSource, "keep.txt")
	if err := os.WriteFile(marker, []byte("replacement"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(replacementSource, targetPath); err != nil {
		t.Fatal(err)
	}
	marker = filepath.Join(targetPath, "keep.txt")

	err = removeMutationDirectory(parent, "target", expected)
	if !errors.Is(err, unix.ESTALE) {
		t.Fatalf("removeMutationDirectory error=%v, want ESTALE", err)
	}
	if got, readErr := os.ReadFile(marker); readErr != nil || string(got) != "replacement" {
		t.Fatalf("replacement tree changed: content=%q err=%v", got, readErr)
	}
}
