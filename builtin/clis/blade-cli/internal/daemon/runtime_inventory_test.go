package daemon

import (
	"os"
	"path/filepath"
	"testing"
)

func TestRefreshShellPathUsesCurrentLoginEnvironment(t *testing.T) {
	dir := t.TempDir()
	shell := filepath.Join(dir, "shell")
	if err := os.WriteFile(shell, []byte("#!/bin/sh\nprintf '%s\\n' \"__BLADE_DAEMON_PATH__=$HOME/bin:$PATH\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SHELL", shell)
	t.Setenv("PATH", "/usr/bin")

	if err := refreshShellPath(filepath.Join(dir, "home")); err != nil {
		t.Fatal(err)
	}
	if got, want := os.Getenv("PATH"), filepath.Join(dir, "home", "bin")+":/usr/bin"; got != want {
		t.Fatalf("PATH = %q, want %q", got, want)
	}
}
