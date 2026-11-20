package tools

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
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

func TestBashRelativeCWDUsesSessionDirectory(t *testing.T) {
	for _, tc := range []struct{ cwd, raw, home, namespace, want string }{
		{"/workspace/project", "sub", "/home/agent", "sandbox", "/workspace/project/sub"},
		{"/workspace/project", "$HOME/sub", "/home/agent", "sandbox", "/home/agent/sub"},
		{"/workspace/project", "${HOME}/sub", "/home/agent", "sandbox", "/home/agent/sub"},
		{"/workspace/project", "~/sub", "/home/agent", "sandbox", "/home/agent/sub"},
	} {
		e := &inputExecution{}
		d := &Dispatcher{execution: e, spec: serverapi.RunSpec{CWD: tc.cwd, RuntimeHome: tc.home}}
		r := d.Call(context.Background(), "root", "bash:Bash", "call", map[string]any{"description": "fixture command", "command": "echo test", "cwd": tc.raw})
		if r.IsError || e.command.CWD != tc.want {
			t.Fatalf("cwd=%q want=%q result=%+v", e.command.CWD, tc.want, r)
		}
	}
}

func TestBashCWDUsesCallEnvironment(t *testing.T) {
	e := &inputExecution{}
	d := &Dispatcher{execution: e, spec: serverapi.RunSpec{CWD: "/workspace/project"}}
	r := d.Call(context.Background(), "root", "bash:Bash", "call", map[string]any{
		"description": "fixture command", "command": "pwd", "cwd": "${PROJECT_DIR}/web",
		"env": map[string]any{"PROJECT_DIR": "/root/projects/example"},
	})
	if r.IsError || e.command.CWD != "/root/projects/example/web" {
		t.Fatalf("cwd=%q result=%+v", e.command.CWD, r)
	}
}

func TestQwenWritePreservesRequestedFilename(t *testing.T) {
	for _, exists := range []bool{false, true} {
		e := &inputExecution{existing: map[string]bool{"/workspace/报告 Q1.txt": exists}}
		d := &Dispatcher{execution: e, spec: serverapi.RunSpec{Model: "qwen3.5/proxy", CWD: "/workspace"}}
		args := map[string]any{"file_path": "报告 Q1.txt", "content": "new"}
		r := d.Call(context.Background(), "root", "file:Write", "call", args)
		want := "/workspace/报告 Q1.txt"
		if r.IsError || len(e.paths) != 1 || e.paths[0] != want || args["file_path"] != "报告 Q1.txt" {
			t.Fatalf("result=%+v paths=%v args=%v", r, e.paths, args)
		}
	}
}

func TestToolInputRepairOnlyUsesExistingFilePaths(t *testing.T) {
	for _, tool := range []string{"Read", "Edit", "Ls", "Grep"} {
		t.Run(tool, func(t *testing.T) {
			e := &inputExecution{existing: map[string]bool{"/workspace/目录A/报告Q1.txt": true}}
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
		if r.IsError || e.command.Text != command || e.command.CWD != "/workspace/sub" {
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
		{"cat <<EOF\nx & y\nEOF", false},
		{"cat << 'EOF'\nhttps://example.org/a?one=1&two=2\nEOF\n", false},
		{"cat <<-\"EOF\"\n\t<a>x & y</a>\n\tEOF\nsleep 1 &", true},
		{"cat <<EOF\r\nx & y\r\nEOF\r\nsleep 1 &", true},
		{"cat <<ONE <<TWO\nfirst & second\nONE\nthird & fourth\nTWO\n", false},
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
			d := &Dispatcher{execution: e, workspace: t.TempDir(), spec: serverapi.RunSpec{Model: "qwen3.5", CWD: "/workspace", SessionID: "s1", UserID: "alice", BgHostRoot: filepath.Join(t.TempDir(), "bg"), BgContainerRoot: "/var/blade/bg"}}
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
			want := "cat '报告 Q1/a.txt'"
			if actual != want || e.command.CWD != "/workspace/sub" || args["command"] != "cat '报告 Q1/a.txt'" {
				t.Fatalf("command=%q cwd=%q args=%v", actual, e.command.CWD, args)
			}
		}
	}
}

func TestBashAndBgBashRequireDescriptionAndAllowSpaces(t *testing.T) {
	for _, name := range []string{"Bash", "BgBash"} {
		e := &inputExecution{}
		dispatcher := &Dispatcher{
			execution: e, workspace: t.TempDir(),
			spec: serverapi.RunSpec{CWD: "/workspace", SessionID: "s1", UserID: "alice",
				BgHostRoot: filepath.Join(t.TempDir(), "bg"), BgContainerRoot: "/var/blade/bg"},
		}
		args := map[string]any{"command": `mkdir "2026 Q4 报表"`}
		if result := dispatcher.Call(context.Background(), "root", name, "mkdir", args); !result.IsError || e.command.Text != "" {
			t.Fatalf("%s ran without description: %+v", name, result)
		}
		args["description"] = "创建目录"
		if result := dispatcher.Call(context.Background(), "root", name, "mkdir", args); result.IsError || e.command.Text == "" {
			t.Fatalf("%s refused the directory name: %+v", name, result)
		}
	}
}
