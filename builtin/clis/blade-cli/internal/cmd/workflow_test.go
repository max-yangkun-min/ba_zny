package cmd

import (
	"strings"
	"testing"
	"time"
)

func TestRunWorkflowShellPassesEnvVerbatim(t *testing.T) {
	res := runWorkflowShell(workflowShRequest{
		Command: `printf '%s' "$BLADE_STEP_x"`,
		Env:     map[string]string{"BLADE_STEP_x": "a  b $(echo PWNED) `id` ; rm *"},
		Timeout: 5,
	})
	if res.ExitCode != 0 || res.TimedOut {
		t.Fatalf("unexpected result: %+v", res)
	}
	if res.Stdout != "a  b $(echo PWNED) `id` ; rm *" {
		t.Fatalf("value was re-parsed by shell: %q", res.Stdout)
	}
}

func TestRunWorkflowShellExitCodeAndStderr(t *testing.T) {
	res := runWorkflowShell(workflowShRequest{Command: "echo out; echo err >&2; exit 3", Timeout: 5})
	if res.ExitCode != 3 || strings.TrimSpace(res.Stdout) != "out" || strings.TrimSpace(res.Stderr) != "err" {
		t.Fatalf("unexpected result: %+v", res)
	}
}

func TestRunWorkflowShellTimeoutKillsProcessGroup(t *testing.T) {
	start := time.Now()
	res := runWorkflowShell(workflowShRequest{Command: "sleep 30 & sleep 30; echo late", Timeout: 0.3})
	if !res.TimedOut || res.ExitCode != 124 {
		t.Fatalf("expected timeout, got %+v", res)
	}
	if time.Since(start) > 5*time.Second {
		t.Fatalf("timeout did not kill the process group promptly")
	}
}

func TestRunWorkflowShellCapsOutput(t *testing.T) {
	res := runWorkflowShell(workflowShRequest{Command: "head -c 300000 /dev/zero | tr '\\0' x", Timeout: 5})
	if len(res.Stdout) != workflowShOutputCap || !res.StdoutTruncated {
		t.Fatalf("expected capped output, got len=%d truncated=%v", len(res.Stdout), res.StdoutTruncated)
	}
}
