package daemon

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"time"
)

// AgentRuntime is the small, provider-neutral inventory exchanged during the
// daemon handshake. The daemon remains responsible for launching the provider.
type AgentRuntime struct {
	ID           string          `json:"id"`
	Provider     string          `json:"provider"`
	Protocol     string          `json:"protocol"`
	DisplayName  string          `json:"display_name"`
	Version      string          `json:"version,omitempty"`
	Status       string          `json:"status"`
	Capabilities map[string]bool `json:"capabilities,omitempty"`
	Diagnostic   string          `json:"diagnostic,omitempty"`
}

var runtimeProbeMu sync.Mutex

func discoverAgentRuntimes(home string) []AgentRuntime {
	runtimeProbeMu.Lock()
	defer runtimeProbeMu.Unlock()
	_ = refreshShellPath(home)

	specs := []struct {
		id, provider, protocol, display, executable string
		capabilities                                map[string]bool
	}{
		{"rt_codex", "codex", "codex-app-server", "Codex", "codex", map[string]bool{"streaming": true, "approval": true, "resume": true}},
		{"rt_claude", "claude", "claude-stream-json", "Claude Code", "claude", map[string]bool{"streaming": true}},
		{"rt_opencode", "opencode", "opencode-json", "OpenCode", "opencode", map[string]bool{"streaming": true}},
		{"rt_pi", "pi", "pi-rpc", "Pi", "pi", map[string]bool{"streaming": true}},
	}
	runtimes := make([]AgentRuntime, 0, len(specs))
	for _, spec := range specs {
		path, err := exec.LookPath(spec.executable)
		if err != nil {
			continue
		}
		runtime := AgentRuntime{ID: spec.id, Provider: spec.provider, Protocol: spec.protocol, DisplayName: spec.display, Status: "ready", Capabilities: spec.capabilities}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		output, probeErr := hideConsole(exec.CommandContext(ctx, path, "--version")).Output()
		cancel()
		if probeErr != nil {
			runtime.Status = "degraded"
			runtime.Diagnostic = spec.provider + " found but version probe failed"
		} else if version := firstLine(string(output)); version != "" {
			runtime.Version = version
		}
		runtimes = append(runtimes, runtime)
	}
	return runtimes
}

func refreshShellPath(home string) error {
	if runtime.GOOS == "windows" {
		return refreshWindowsShellPath(home)
	}
	shell := strings.TrimSpace(os.Getenv("SHELL"))
	if shell == "" {
		if runtime.GOOS == "darwin" {
			shell = "/bin/zsh"
		} else {
			shell = "/bin/sh"
		}
	}
	const marker = "__BLADE_DAEMON_PATH__="
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	cmd := hideConsole(exec.CommandContext(ctx, shell, "-ilc", `if [ -r "$HOME/.profile" ]; then . "$HOME/.profile"; fi; printf '%s\n' "__BLADE_DAEMON_PATH__=$PATH"`))
	cmd.Env = shellEnv(home)
	output, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("load login shell PATH: %w", err)
	}
	lines := strings.Split(string(output), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		if !strings.HasPrefix(lines[i], marker) {
			continue
		}
		path := strings.TrimSpace(strings.TrimPrefix(lines[i], marker))
		if path == "" {
			return fmt.Errorf("login shell returned an empty PATH")
		}
		return os.Setenv("PATH", path)
	}
	return fmt.Errorf("login shell did not return a PATH marker")
}

func refreshWindowsShellPath(home string) error {
	shell, err := exec.LookPath("powershell.exe")
	if err != nil {
		shell, err = exec.LookPath("pwsh.exe")
	}
	if err != nil {
		return nil
	}
	const marker = "__BLADE_DAEMON_PATH__="
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	// Windows PowerShell otherwise writes the active OEM/ANSI code page to its
	// pipe. Reading those bytes as UTF-8 corrupts non-ASCII install directories
	// every time inventory refresh updates the daemon's process PATH.
	cmd := hideConsole(exec.CommandContext(ctx, shell, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `if (Test-Path -LiteralPath $PROFILE) { . $PROFILE }; [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Write-Output "__BLADE_DAEMON_PATH__=$env:PATH"`))
	// Keep the real Windows profile variables. PowerShell 5.1 can exit before
	// writing stdout when USERPROFILE is replaced with a temporary directory;
	// the daemon only needs the inherited PATH here, which already contains the
	// managed tool directory.
	cmd.Env = os.Environ()
	output, err := cmd.Output()
	if err != nil {
		// Keep the inherited PATH when a console-less PowerShell instance is
		// unavailable or exits early. The daemon's managed tool directory is
		// already present there; losing it would be worse than skipping refresh.
		return nil
	}
	lines := strings.Split(string(output), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		if !strings.HasPrefix(lines[i], marker) {
			continue
		}
		path := strings.TrimSpace(strings.TrimPrefix(lines[i], marker))
		if path == "" {
			return fmt.Errorf("PowerShell returned an empty PATH")
		}
		return os.Setenv("PATH", path)
	}
	return fmt.Errorf("PowerShell did not return a PATH marker")
}

func shellEnv(home string) []string {
	env := make([]string, 0, len(os.Environ())+2)
	for _, item := range os.Environ() {
		if strings.HasPrefix(item, "HOME=") || strings.HasPrefix(item, "USERPROFILE=") {
			continue
		}
		env = append(env, item)
	}
	return append(env, "HOME="+home, "USERPROFILE="+home)
}

func firstLine(value string) string {
	return strings.TrimSpace(strings.SplitN(value, "\n", 2)[0])
}
