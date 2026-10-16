package server

import (
	"os"
	"path/filepath"
	"testing"
)

func connectorCopySource(t *testing.T) string {
	t.Helper()
	source := t.TempDir()
	if err := os.Mkdir(filepath.Join(source, "nested"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "nested", "payload"), []byte("expected"), 0600); err != nil {
		t.Fatal(err)
	}
	return source
}

func TestConnectorPublishRejectsDestinationSymlink(t *testing.T) {
	source := connectorCopySource(t)
	destination, outside := t.TempDir(), t.TempDir()
	if err := os.Symlink(outside, filepath.Join(destination, "nested")); err != nil {
		t.Skip(err)
	}
	target, err := os.OpenRoot(destination)
	if err != nil {
		t.Fatal(err)
	}
	defer target.Close()
	if err := copyConnectorPackage(source, target); err == nil {
		t.Fatal("destination symlink accepted")
	}
	if _, err := os.Stat(filepath.Join(outside, "payload")); !os.IsNotExist(err) {
		t.Fatal("copy escaped rooted destination", err)
	}
}

func TestConnectorPublishStaysOnDescriptorAfterPathReplacement(t *testing.T) {
	source := connectorCopySource(t)
	parent, outside := t.TempDir(), t.TempDir()
	original, kept := filepath.Join(parent, "stage"), filepath.Join(parent, "kept")
	if err := os.Mkdir(original, 0700); err != nil {
		t.Fatal(err)
	}
	target, err := os.OpenRoot(original)
	if err != nil {
		t.Fatal(err)
	}
	defer target.Close()
	if err := os.Rename(original, kept); err != nil {
		t.Skip(err)
	}
	if err := os.Symlink(outside, original); err != nil {
		t.Skip(err)
	}
	if err := copyConnectorPackage(source, target); err != nil {
		t.Fatal(err)
	}
	payload, err := os.ReadFile(filepath.Join(kept, "nested", "payload"))
	if err != nil || string(payload) != "expected" {
		t.Fatal("descriptor publication failed", err)
	}
	entries, err := os.ReadDir(outside)
	if err != nil || len(entries) != 0 {
		t.Fatal("pathname replacement escaped destination", entries, err)
	}
}
