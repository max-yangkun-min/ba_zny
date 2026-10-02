package tools

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type inputExecution struct {
	backgroundExecution
	existing map[string]bool
	paths    []string
}

func (e *inputExecution) Stat(_ context.Context, name string) (execution.FileInfo, error) {
	return execution.FileInfo{Exists: e.existing[name], Size: 3, CanonicalPath: filepath.Clean(name)}, nil
}
func (e *inputExecution) ReadFile(_ context.Context, name string, _ int) ([]byte, error) {
	e.paths = append(e.paths, name)
	return []byte("old"), nil
}
func (e *inputExecution) WriteFile(_ context.Context, name string, _ []byte, _ ...string) error {
	e.paths = append(e.paths, name)
	return nil
}
func (e *inputExecution) List(_ context.Context, name string) ([]execution.FileEntry, error) {
	e.paths = append(e.paths, name)
	return nil, nil
}

func TestPlanningBashRejectsMutatingAndRedirectedCommands(t *testing.T) {
	for _, command := range []string{"rm -f file", "blade kb search", "blade kb search q; touch file", "blade kb search q > file", "blade kb search q --api-url=https://other", "blade kb search q --api-token token", "blade kb search 'unterminated"} {
		t.Run(command, func(t *testing.T) {
			e := &inputExecution{}
			d := &Dispatcher{execution: e, spec: serverapi.RunSpec{Mode: "planning", CWD: "/workspace"}}
			r := d.Call(context.Background(), "root", "bash:Bash", "call", map[string]any{"description": "fixture command", "command": command})
			if !r.IsError || e.command.Text != "" {
				t.Fatalf("planning command reached execution: %q %+v", command, r)
			}
		})
	}
}

func TestPlanningBashRebuildsLiteralArgumentsAndFiltersEnvironment(t *testing.T) {
	e := &inputExecution{}
	d := &Dispatcher{execution: e, env: map[string]string{"BASH_ENV": "unsafe", "PATH": "unsafe", "BLADE_API_TOKEN": "test-token", "NO_PROXY": "localhost"}, spec: serverapi.RunSpec{Mode: "planning", CWD: "/workspace"}}
	args := map[string]any{"command": `blade kb search "$(touch unsafe)"`, "description": "search"}
	r := d.Call(context.Background(), "root", "bash:Bash", "call", args)
	if r.IsError || !strings.Contains(e.command.Text, "/usr/local/bin/blade") || !strings.Contains(e.command.Text, `'$(touch unsafe)'`) {
		t.Fatalf("not a literal trusted search: %+v %+v", r, e.command)
	}
	if len(e.command.Env) != 2 || e.command.Env["BLADE_API_TOKEN"] != "test-token" {
		t.Fatalf("unexpected environment: %v", e.command.Env)
	}
	e.command = execution.Command{}
	args["env"] = map[string]any{"SAFE": "value"}
	if r := d.Call(context.Background(), "root", "bash:Bash", "call", args); !r.IsError || e.command.Text != "" {
		t.Fatal("planning accepted a custom environment")
	}
}

func TestBashRelativeCWDUsesSessionDirectory(t *testing.T) {
	for _, tc := range []struct{ cwd, raw, home, namespace, want string }{
		{"/workspace/project", "sub", "/home/agent", "sandbox", "/workspace/project/sub"},
		{"/workspace/project", "$HOME/sub", "/home/agent", "sandbox", "/home/agent/sub"},
		{`C:\work\project`, "sub", `C:\Users\agent`, "native", `C:\work\project\sub`},
	} {
		e := &inputExecution{}
		d := &Dispatcher{execution: e, spec: serverapi.RunSpec{CWD: tc.cwd, RuntimeHome: tc.home, PathNamespace: tc.namespace}}
		r := d.Call(context.Background(), "root", "bash:Bash", "call", map[string]any{"description": "fixture command", "command": "echo test", "cwd": tc.raw})
		if r.IsError || e.command.CWD != tc.want {
			t.Fatalf("cwd=%q want=%q result=%+v", e.command.CWD, tc.want, r)
		}
	}
}

func TestQwenRepairsOnlyMissingOriginalPathsWithoutMutatingInput(t *testing.T) {
	for _, exists := range []bool{false, true} {
		e := &inputExecution{existing: map[string]bool{"/workspace/报告 Q1.txt": exists}}
		d := &Dispatcher{execution: e, spec: serverapi.RunSpec{Model: "qwen3.5/proxy", CWD: "/workspace"}}
		args := map[string]any{"file_path": "报告 Q1.txt", "content": "new"}
		r := d.Call(context.Background(), "root", "file:Write", "call", args)
		want := "/workspace/报告Q1.txt"
		if exists {
			want = "/workspace/报告 Q1.txt"
		}
		if r.IsError || len(e.paths) != 1 || e.paths[0] != want || args["file_path"] != "报告 Q1.txt" {
			t.Fatalf("result=%+v paths=%v args=%v", r, e.paths, args)
		}
	}
}

func TestPlanningLexerMatchesPythonShlexFixture(t *testing.T) {
	// Generated with the replaced provider's shlex(posix=True,
	// punctuation_chars=";&|<>()", whitespace_split=True), not shell eval.
	data, err := os.ReadFile("testdata/planning_words.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Command string
		Words   []string
		Error   bool
	}
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for _, tc := range cases {
		words, err := planningWords(tc.Command)
		if (err != nil) != tc.Error || err == nil && !reflect.DeepEqual(words, tc.Words) {
			t.Fatalf("%q got=%q/%v want=%q error=%v", tc.Command, words, err, tc.Words, tc.Error)
		}
	}
}

func TestPlanningReconstructionDoesNotExecuteSubstitutions(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("POSIX shell unavailable")
	}
	root := t.TempDir()
	marker := filepath.Join(root, "must-not-exist")
	query := "$(touch " + marker + ")"
	d := &Dispatcher{spec: serverapi.RunSpec{Mode: "planning", CWD: root}}
	command, _, _, err := d.bashInput(context.Background(), map[string]any{"description": "fixture command", "command": "blade kb search " + shellQuote(query)})
	if err != nil {
		t.Fatal(err)
	}
	prefix := shellQuote("/usr/local/bin/blade")
	if !strings.HasPrefix(command, prefix) {
		t.Fatalf("untrusted executable: %s", command)
	}
	// Substitute a harmless printf only for the fixed trusted binary. The
	// untrusted argument encoding is executed exactly as sent by the tool.
	output, err := exec.Command("sh", "-c", "printf '%s\\n'"+strings.TrimPrefix(command, prefix)).Output()
	if err != nil || string(output) != "kb\nsearch\n"+query+"\n" {
		t.Fatalf("output=%q error=%v", output, err)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("a quoted substitution was executed")
	}
}

func TestToolInputRepairCoversFileToolsAndQuotedBash(t *testing.T) {
	for _, tool := range []string{"Read", "Write", "Edit", "Ls", "Grep"} {
		t.Run(tool, func(t *testing.T) {
			e := &inputExecution{}
			d := &Dispatcher{execution: e, spec: serverapi.RunSpec{Model: "QWEN3.5", CWD: "/workspace"}}
			args := map[string]any{"file_path": "目录 A/报告 Q1.txt", "path": "目录 A/报告 Q1.txt", "content": "new", "pattern": "x"}
			args["edits"] = []any{map[string]any{"old_text": "old", "new_text": "new"}}
			r := d.Call(context.Background(), "root", tool, "call", args)
			want := "/workspace/目录A/报告Q1.txt"
			if r.IsError || r.Interrupted {
				t.Fatalf("%+v", r)
			}
			if tool == "Grep" {
				if !strings.Contains(e.command.Text, want) {
					t.Fatalf("%s", e.command.Text)
				}
			} else if len(e.paths) == 0 || e.paths[0] != want {
				t.Fatalf("paths=%v", e.paths)
			}
		})
	}
	for _, model := range []string{"qwen3.5/proxy", "other-model"} {
		e := &inputExecution{}
		d := &Dispatcher{execution: e, spec: serverapi.RunSpec{Model: model, CWD: "/workspace"}}
		command := `cat '目录 A/报告 Q1.txt'; echo '中文 A'`
		r := d.Call(context.Background(), "root", "Bash", "call", map[string]any{"description": "fixture command", "command": command, "cwd": "sub"})
		want := command
		if model == "qwen3.5/proxy" {
			want = `cat '目录A/报告Q1.txt'; echo '中文 A'`
		}
		if r.IsError || e.command.Text != want || e.command.CWD != "/workspace/sub" {
			t.Fatalf("result=%+v command=%+v", r, e.command)
		}
	}
}

func TestBackgroundOperatorGuardKeepsQuotesAndRedirections(t *testing.T) {
	for _, tc := range []struct {
		command string
		reject  bool
	}{
		{"sleep 10 &", true}, {"sleep 10 && echo done", false}, {`echo "a&b"`, false}, {`echo a\&b`, false}, {"echo x &>out", false}, {"echo x 2>&1", false}, {"echo x |& cat", false},
	} {
		if got := unquotedBackground(tc.command); got != tc.reject {
			t.Fatalf("%q = %v", tc.command, got)
		}
	}
}

func TestQwenForegroundAndBackgroundRespectOriginalPathAtExplicitCWD(t *testing.T) {
	for _, background := range []bool{false, true} {
		for _, exists := range []bool{false, true} {
			e := &inputExecution{existing: map[string]bool{"/workspace/sub/报告 Q1/a.txt": exists}}
			d := &Dispatcher{execution: e, workspace: t.TempDir(), spec: serverapi.RunSpec{Model: "qwen3.5", RuntimeType: "sandbox", CWD: "/workspace", SessionID: "s1", UserID: "alice", BgHostRoot: filepath.Join(t.TempDir(), "bg"), BgContainerRoot: "/var/blade/bg"}}
			args := map[string]any{"description": "fixture command", "command": "cat '报告 Q1/a.txt'", "cwd": "sub"}
			name := "Bash"
			if background {
				name = "BgBash"
			}
			r := d.Call(context.Background(), "root", name, "call", args)
			if r.IsError || r.Interrupted {
				t.Fatalf("%s result=%+v", name, r)
			}
			actual := e.command.Text
			if background {
				var result struct {
					TaskID string `json:"task_id"`
				}
				if err := json.Unmarshal([]byte(r.Output), &result); err != nil {
					t.Fatal(err)
				}
				data, err := os.ReadFile(filepath.Join(d.spec.BgHostRoot, result.TaskID, "cmd.sh"))
				if err != nil {
					t.Fatal(err)
				}
				actual = string(data)
			}
			want := "cat '报告Q1/a.txt'"
			if exists {
				want = "cat '报告 Q1/a.txt'"
			}
			if actual != want || e.command.CWD != "/workspace/sub" || args["command"] != "cat '报告 Q1/a.txt'" {
				t.Fatalf("command=%q cwd=%q args=%v", actual, e.command.CWD, args)
			}
		}
	}
}
