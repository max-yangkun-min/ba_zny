package tools

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"sort"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type grepColonMatch struct {
	Path       string `json:"path"`
	LineNumber int    `json:"line_number"`
	Line       string `json:"line"`
}

func TestGrepPOSIXColonPaths(t *testing.T) {
	for _, namespace := range []string{"sandbox", "native"} {
		t.Run(namespace, func(t *testing.T) {
			env := &fakeEnvironment{finalOutput: "/work/data:2026/report:final.txt\x002:needle: detail:more\n/work/other.txt\x001:needle\n\n（输出已截断）"}
			d := &Dispatcher{execution: env, spec: serverapi.RunSpec{PathNamespace: namespace, CWD: "/work"}}
			result := d.grep(context.Background(), "call", map[string]any{"pattern": "needle", "include": "2026/report:final.txt"})
			if result.IsError {
				t.Fatal(result.Output)
			}
			want := []grepColonMatch{{"/work/data:2026/report:final.txt", 2, "needle: detail:more"}}
			if got := decodeGrepColonMatches(t, result.Output); !reflect.DeepEqual(got, want) {
				t.Fatalf("matches=%+v want=%+v", got, want)
			}
		})
	}
}

// Run the dispatcher's actual shell command with a PATH containing exactly one
// search binary, so the fallback is exercised even when rg is installed.
type grepColonCommandEnvironment struct {
	fakeEnvironment
	searchPath string
	truncated  bool
}

func (e *grepColonCommandEnvironment) Execute(ctx context.Context, command execution.Command, _ func([]byte)) (execution.CommandResult, error) {
	e.command = command
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", command.Text)
	cmd.Dir = command.CWD
	cmd.Env = append(os.Environ(), "PATH="+e.searchPath)
	output, err := cmd.CombinedOutput()
	e.finalOutput = string(output)
	result := execution.CommandResult{Output: string(output), Truncated: e.truncated}
	var exitErr *exec.ExitError
	if err != nil && !errors.As(err, &exitErr) {
		return result, err
	}
	code := cmd.ProcessState.ExitCode()
	result.ExitCode = &code
	return result, nil
}

func TestGrepPOSIXColonPathsWithRealProducers(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX producer regression")
	}
	const pattern = "needle: [.*]"
	const content = pattern + ": detail:more"
	root := t.TempDir()
	filename := filepath.Join(root, "data:2026", "report:final.txt")
	other := filepath.Join(root, "other.txt")
	if err := os.MkdirAll(filepath.Dir(filename), 0700); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{filename: "first\n" + content + "\n", other: pattern + "\n"} {
		if err := os.WriteFile(name, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, producer := range []string{"rg", "grep"} {
		t.Run(producer, func(t *testing.T) {
			binary, err := exec.LookPath(producer)
			if err != nil {
				t.Skipf("%s unavailable", producer)
			}
			version, err := exec.Command(binary, "--version").CombinedOutput()
			if err != nil || producer == "grep" && !strings.Contains(string(version), "GNU grep") {
				t.Skipf("%s producer unavailable: %s", producer, version)
			}
			t.Log(strings.SplitN(string(version), "\n", 2)[0])
			binDir := t.TempDir()
			if err := os.Symlink(binary, filepath.Join(binDir, producer)); err != nil {
				t.Fatal(err)
			}
			for _, tc := range []struct {
				name, path, pattern, include string
				want                         []grepColonMatch
				wantError, truncated         bool
			}{
				{name: "directory", path: root, pattern: pattern, want: []grepColonMatch{{filename, 2, content}, {other, 1, pattern}}},
				{name: "file", path: filename, pattern: pattern, want: []grepColonMatch{{filename, 2, content}}},
				{name: "include after colon", path: root, pattern: pattern, include: "2026/report:final.txt", want: []grepColonMatch{{filename, 2, content}}},
				{name: "include only checks path", path: root, pattern: pattern, include: "detail", want: []grepColonMatch{}},
				{name: "no match", path: root, pattern: "absent", want: []grepColonMatch{}},
				{name: "missing path", path: filepath.Join(root, "missing"), pattern: pattern, wantError: true},
				{name: "truncation suffix", path: filename, pattern: pattern, want: []grepColonMatch{{filename, 2, content}}, truncated: true},
			} {
				t.Run(tc.name, func(t *testing.T) {
					env := &grepColonCommandEnvironment{searchPath: binDir, truncated: tc.truncated}
					d := &Dispatcher{execution: env, spec: serverapi.RunSpec{PathNamespace: "sandbox", CWD: root}}
					result := d.grep(context.Background(), "call", map[string]any{"pattern": tc.pattern, "path": tc.path, "include": tc.include})
					if result.IsError != tc.wantError {
						t.Fatalf("error=%v want=%v output=%q", result.IsError, tc.wantError, result.Output)
					}
					if tc.wantError {
						return
					}
					if got := decodeGrepColonMatches(t, result.Output); !reflect.DeepEqual(got, tc.want) {
						t.Fatalf("matches=%+v want=%+v raw=%q", got, tc.want, env.finalOutput)
					}
					if len(tc.want) > 0 && !strings.Contains(env.finalOutput, "\x00") {
						t.Fatalf("producer did not delimit filenames: %q", env.finalOutput)
					}
				})
			}
		})
	}
}

func decodeGrepColonMatches(t *testing.T, output string) []grepColonMatch {
	t.Helper()
	_, encoded, ok := strings.Cut(output, "\n")
	if !ok {
		t.Fatalf("missing grep display path: %q", output)
	}
	var matches []grepColonMatch
	if err := json.Unmarshal([]byte(encoded), &matches); err != nil {
		t.Fatal(err)
	}
	sort.Slice(matches, func(i, j int) bool { return matches[i].Path < matches[j].Path })
	return matches
}
