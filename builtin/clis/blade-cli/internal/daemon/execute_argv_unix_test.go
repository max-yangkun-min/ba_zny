//go:build !windows

package daemon

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

func TestExecuteArgvBypassesShellStartupAndKeepsCommandBehavior(t *testing.T) {
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("requires bash to check existing command startup behavior")
	}
	workspace := t.TempDir()
	profile := filepath.Join(workspace, "profile")
	if err := os.WriteFile(profile, []byte("printf 'profile-loaded\\n'\n"), 0600); err != nil {
		t.Fatal(err)
	}
	// /etc/profile may reset HOME, so setting HOME alone cannot isolate bash -lc.
	// Assert the normal path still asks for -lc, then run a real Bash with only
	// our BASH_ENV startup file. Real login-profile integration stays in the
	// separate Linux daemon process test, not in the runner's personal dotfiles.
	bin := filepath.Join(workspace, "bin")
	if err := os.Mkdir(bin, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(bash, filepath.Join(bin, "real-bash")); err != nil {
		t.Fatal(err)
	}
	launcher := `#!/bin/sh
if [ "$#" -ne 2 ] || [ "$1" != "-lc" ]; then exit 64; fi
exec /usr/bin/env -i HOME="$HOME" PATH=/usr/bin:/bin BASH_ENV="$BASH_ENV" "${0%/*}/real-bash" --noprofile --norc -c "$2"
`
	if err := os.WriteFile(filepath.Join(bin, "bash"), []byte(launcher), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", workspace)
	t.Setenv("PATH", bin+string(os.PathListSeparator)+"/usr/bin:/bin")
	t.Setenv("ENV", "")
	server := &Server{workspace: workspace, home: workspace}
	for _, direct := range []bool{false, true} {
		params := executeCommandParams{ExecuteCommandParams: daemonrpc.ExecuteCommandParams{ExecutionID: "test-profile", Cwd: workspace, TimeoutSec: 2, Env: map[string]string{"BASH_ENV": profile}}}
		if direct {
			params.Argv = []string{"/bin/sh", "-c", "printf control"}
		} else {
			params.Command = "printf user-command"
		}
		if err := server.prepareExecution(params.ExecutionID); err != nil {
			t.Fatal(err)
		}
		result, err := server.executeCommand(params)
		if err != nil {
			t.Fatal(err)
		}
		output := result.(daemonrpc.CommandResult).Output
		if direct && output != "control" {
			t.Fatalf("argv sourced a startup file: %q", output)
		}
		if !direct && (!strings.Contains(output, "profile-loaded") || !strings.HasSuffix(output, "user-command")) {
			t.Fatalf("normal command lost shell startup semantics: %q", output)
		}
	}
}
