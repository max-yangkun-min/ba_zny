package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLoadWorkspaceEnvironmentMatrix(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "server"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "pyproject.toml"), []byte("[project]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Chdir(root)

	for _, tc := range []struct {
		name, process, dotenv, want string
		unset                       bool
	}{
		{name: "unset", unset: true, want: "workspace"},
		{name: "empty", want: "workspace"},
		{name: "dotenv", unset: true, dotenv: "from-dotenv", want: "from-dotenv"},
		{name: "empty-blocks-dotenv", dotenv: "from-dotenv", want: "workspace"},
		{name: "explicit-wins-dotenv", process: "from-process", dotenv: "from-dotenv", want: "from-process"},
		{name: "absolute", process: filepath.Join(root, "absolute"), want: "absolute"},
		{name: "whitespace-is-a-path", process: "  ", dotenv: "from-dotenv", want: "  "},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("WORKSPACE_PATH", tc.process)
			if tc.unset {
				if err := os.Unsetenv("WORKSPACE_PATH"); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.WriteFile(filepath.Join(root, ".env"), []byte("WORKSPACE_PATH="+tc.dotenv+"\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			cfg, err := Load()
			if err != nil {
				t.Fatal(err)
			}
			if cfg.Workspace != filepath.Join(root, tc.want) {
				t.Fatalf("workspace=%q, want %q", cfg.Workspace, filepath.Join(root, tc.want))
			}
		})
	}
}
