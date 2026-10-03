package tools

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestGrepWindowsCommandAndMatches(t *testing.T) {
	for _, cwd := range []string{`C:\Users\O'Brien\project [1]`, `\\server\share\project`} {
		t.Run(cwd, func(t *testing.T) {
			env := &fakeEnvironment{finalOutput: cwd + "\\notes.txt:12:needle: detail\r\n" + cwd + "\\other.txt:3:needle\r\n"}
			d := &Dispatcher{execution: env, spec: serverapi.RunSpec{PathNamespace: "native", CWD: cwd}}
			result := d.grep(context.Background(), "call", map[string]any{"pattern": `a'b "$x" [.*]`, "include": "notes"})
			if result.IsError {
				t.Fatal(result.Output)
			}
			for _, want := range []string{"Get-Item -LiteralPath '" + strings.ReplaceAll(cwd, "'", "''") + "'", "-Pattern 'a''b \"$x\" [.*]'", "-SimpleMatch -CaseSensitive -Encoding UTF8", "exit 0", "exit 2"} {
				if !strings.Contains(env.command.Text, want) {
					t.Fatalf("command missing %q: %s", want, env.command.Text)
				}
			}
			if strings.Contains(env.command.Text, "command -v") {
				t.Fatalf("POSIX command: %s", env.command.Text)
			}
			var matches []struct {
				Path       string `json:"path"`
				LineNumber int    `json:"line_number"`
				Line       string `json:"line"`
			}
			if err := json.Unmarshal([]byte(strings.SplitN(result.Output, "\n", 2)[1]), &matches); err != nil {
				t.Fatal(err)
			}
			if len(matches) != 1 || matches[0].Path != cwd+`\notes.txt` || matches[0].LineNumber != 12 || matches[0].Line != "needle: detail" {
				t.Fatalf("matches=%+v", matches)
			}
		})
	}
}

func TestGrepKeepsPOSIXCommand(t *testing.T) {
	for _, namespace := range []string{"sandbox", "native"} {
		env := &fakeEnvironment{finalOutput: "/workspace/notes.txt\x002:needle\n"}
		d := &Dispatcher{execution: env, spec: serverapi.RunSpec{PathNamespace: namespace, CWD: "/workspace"}}
		result := d.grep(context.Background(), "call", map[string]any{"pattern": "needle"})
		if result.IsError || !strings.HasPrefix(env.command.Text, "if command -v rg ") || !strings.Contains(env.command.Text, "grep -RHIn -F") {
			t.Fatalf("result=%+v command=%s", result, env.command.Text)
		}
	}
}

func TestWindowsGrepPowerShell(t *testing.T) {
	shell := "powershell.exe"
	if runtime.GOOS != "windows" {
		shell = "pwsh"
	}
	binary, err := exec.LookPath(shell)
	if err != nil {
		t.Skip("PowerShell unavailable; command construction is covered separately")
	}
	root := filepath.Join(t.TempDir(), "O'Brien [project]")
	if err := os.MkdirAll(filepath.Join(root, ".hidden"), 0700); err != nil {
		t.Fatal(err)
	}
	pattern := `a'b "$x" [.*] café 中文 ‘ ’ ‚ ‛`
	filename := filepath.Join(root, "notes [1].txt")
	for name, content := range map[string]string{"notes [1].txt": "first\n" + pattern + ": detail\n", "case.txt": strings.ToUpper(pattern), ".hidden/secret.txt": pattern, ".secret.txt": pattern, "binary.dat": "\x00" + pattern} {
		if err := os.WriteFile(filepath.Join(root, filepath.FromSlash(name)), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	// Unix permissions let the Linux PowerShell regression exercise the same
	// unreadable-child behavior without changing Windows ACLs.
	if runtime.GOOS != "windows" {
		blockedFile := filepath.Join(root, "unreadable.txt")
		blockedDir := filepath.Join(root, ".hidden", "blocked")
		if err := os.WriteFile(blockedFile, []byte(pattern), 0000); err != nil {
			t.Fatal(err)
		}
		if err := os.Mkdir(blockedDir, 0000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(blockedDir, 0700) })
		if _, err := os.ReadFile(blockedFile); err == nil {
			// Root can bypass permissions, so avoid treating that as coverage.
			t.Log("unreadable-child fixture not enforced by this user")
			_ = os.Remove(blockedFile)
		}
	}
	for _, tc := range []struct {
		name, path, pattern  string
		wantMatch, wantError bool
	}{
		{"directory", root, pattern, true, false}, {"file", filename, pattern, true, false}, {"no match", root, "absent", false, false}, {"missing", filepath.Join(root, "missing"), pattern, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			output, err := exec.Command(binary, "-NoProfile", "-NonInteractive", "-Command", windowsGrepCommand(tc.pattern, tc.path)).CombinedOutput()
			if (err != nil) != tc.wantError {
				t.Fatalf("err=%v output=%s", err, output)
			}
			if tc.wantError {
				return
			}
			got := strings.ReplaceAll(string(output), "\r\n", "\n")
			want := ""
			if tc.wantMatch {
				want = filename + ":2:" + pattern + ": detail\n"
			}
			if got != want {
				t.Fatalf("output=%q want=%q", got, want)
			}
		})
	}
}
