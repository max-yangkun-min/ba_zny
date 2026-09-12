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

// discoverAgentRuntimes reloads the user's login shell environment before
// looking up providers. A daemon can outlive the shell which started it, so
// the process PATH is otherwise stale after the user installs a provider or
// edits ~/.profile.
func discoverAgentRuntimes(home string) []AgentRuntime {
	runtimeProbeMu.Lock()
	defer runtimeProbeMu.Unlock()
	_ = refreshShellPath(home)

	specs := []struct {
		id, provider, protocol, display, executable string
		capabilities                                map[string]bool
	}{
		// resume 只给真正实现了续接的 provider。Codex 走 resumeNativeCodex 把
		// thread 交回 app-server；Claude Code、Pi、OpenCode 目前只把 thread id
		// 存在 Go 结构体里，启动和 Chat 都没把它交回供应商，daemon 重启后新进程
		// 是空上下文。这里如实标注，不承诺没有的能力。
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
		// Keep the inherited PATH when PowerShell is unavailable. The terminal
		// itself will report a clear executable error if a provider is selected.
		return nil
	}
	const marker = "__BLADE_DAEMON_PATH__="
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	cmd := hideConsole(exec.CommandContext(ctx, shell, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `if (Test-Path -LiteralPath $PROFILE) { . $PROFILE }; Write-Output "__BLADE_DAEMON_PATH__=$env:PATH"`))
	cmd.Env = shellEnv(home)
	output, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("load PowerShell PATH: %w", err)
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
