package main

import (
	"flag"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestWorkspaceOptionUsesSharedConfigDefaults(t *testing.T) {
	for _, tc := range []struct {
		name, process, dotenv, workspaceFlag, want string
		unset, explicit                            bool
	}{
		{name: "unset", unset: true, want: "workspace"},
		{name: "empty-env-blocks-dotenv", dotenv: "from-dotenv", want: "workspace"},
		{name: "dotenv", unset: true, dotenv: "from-dotenv", want: "from-dotenv"},
		{name: "explicit-env", process: "from-process", dotenv: "from-dotenv", want: "from-process"},
		{name: "empty-flag", process: "from-process", explicit: true, want: "from-process"},
		{name: "explicit-flag", process: "from-process", workspaceFlag: "from-flag", explicit: true, want: "nested/from-flag"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			for _, dir := range []string{"server", "nested"} {
				if err := os.Mkdir(filepath.Join(root, dir), 0o755); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.WriteFile(filepath.Join(root, "pyproject.toml"), []byte("[project]\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(root, ".env"), []byte("WORKSPACE_PATH="+tc.dotenv+"\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			t.Chdir(filepath.Join(root, "nested"))
			t.Setenv("WORKSPACE_PATH", tc.process)
			if tc.unset {
				if err := os.Unsetenv("WORKSPACE_PATH"); err != nil {
					t.Fatal(err)
				}
			}
			oldArgs, oldFlags := os.Args, flag.CommandLine
			t.Cleanup(func() { os.Args, flag.CommandLine = oldArgs, oldFlags })
			// Invalid Redis stops startup after workspace preparation, before any
			// client or listener starts. The real CLI/config path remains exercised.
			os.Args = []string{"runner", "--redis-url=invalid", "--server-url=http://unused.invalid"}
			if tc.explicit {
				os.Args = append(os.Args, "--workspace="+tc.workspaceFlag)
			}
			flag.CommandLine = flag.NewFlagSet("runner", flag.ContinueOnError)
			err := run()
			if err == nil || !strings.Contains(err.Error(), "redis") {
				t.Fatalf("startup should stop at Redis URL parsing, got %v", err)
			}
			if _, err := os.Stat(filepath.Join(root, tc.want, ".runner-service-key")); err != nil {
				t.Fatalf("workspace %q was not prepared: %v", tc.want, err)
			}
		})
	}
}

func TestServerURLOptionIsRequired(t *testing.T) {
	for _, explicitEmpty := range []bool{false, true} {
		name := "unset"
		if explicitEmpty {
			name = "empty"
		}
		t.Run(name, func(t *testing.T) {
			oldArgs, oldFlags := os.Args, flag.CommandLine
			t.Cleanup(func() { os.Args, flag.CommandLine = oldArgs, oldFlags })
			os.Args = []string{"runner", "--workspace=" + t.TempDir(), "--redis-url=invalid"}
			if explicitEmpty {
				os.Args = append(os.Args, "--server-url=")
			}
			flag.CommandLine = flag.NewFlagSet("runner", flag.ContinueOnError)
			if err := run(); err == nil || err.Error() != "--redis-url, --server-url, and positive --user-limit are required" {
				t.Fatalf("missing Python callback URL must fail before startup, got %v", err)
			}
		})
	}
}
