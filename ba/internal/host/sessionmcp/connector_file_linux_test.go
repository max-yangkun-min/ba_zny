package sessionmcp

import (
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestReopenConnectorFilePinsRegularFile(t *testing.T) {
	directory := t.TempDir()
	if err := os.WriteFile(filepath.Join(directory, "plugin.json"), []byte("manifest"), 0600); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(directory)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	file, err := reopenConnectorFile(root, "plugin.json")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	content, err := io.ReadAll(file)
	if err != nil || string(content) != "manifest" {
		t.Fatalf("content=%q err=%v", content, err)
	}
}

func TestReopenConnectorFileRejectsFIFOAndSymlink(t *testing.T) {
	directory := t.TempDir()
	if err := unix.Mkfifo(filepath.Join(directory, "pipe"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("/etc/passwd", filepath.Join(directory, "outside")); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(directory)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	for _, name := range []string{"pipe", "outside"} {
		started := time.Now()
		file, err := reopenConnectorFile(root, name)
		if file != nil {
			file.Close()
			t.Fatalf("%s opened", name)
		}
		if err == nil {
			t.Fatalf("%s accepted", name)
		}
		if elapsed := time.Since(started); elapsed > time.Second {
			t.Fatalf("%s blocked for %s", name, elapsed)
		}
	}
}
