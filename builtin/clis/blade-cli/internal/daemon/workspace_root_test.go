package daemon

import (
	"os"
	"path/filepath"
	"testing"
)

func TestConfinedRootRejectsSymlinkSwapAfterValidation(t *testing.T) {
	base := t.TempDir()
	workspace := filepath.Join(base, "workspace")
	project := filepath.Join(workspace, "project")
	inside := filepath.Join(project, "sub")
	outside := filepath.Join(base, "outside")
	if err := os.MkdirAll(inside, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "secret"), []byte("private"), 0o600); err != nil {
		t.Fatal(err)
	}

	s := &Server{workspace: workspace, home: workspace}
	root, relative, err := s.openConfinedRootPath(project, filepath.Join(inside, "secret"))
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()

	if err := os.Rename(inside, filepath.Join(project, "sub-original")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, inside); err != nil {
		t.Fatal(err)
	}
	if _, err := root.Open(relative); err == nil {
		t.Fatal("opened a path that escaped through a swapped symlink")
	}
}
