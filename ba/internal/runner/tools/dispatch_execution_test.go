package tools

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
)

type fakeEnvironment struct {
	executeErr    error
	fileErr       error
	path          string
	command       execution.Command
	commandOutput string
}

func (*fakeEnvironment) EnsureRunning(context.Context) error { return nil }
func (*fakeEnvironment) Close() error                        { return nil }
func (f *fakeEnvironment) Execute(_ context.Context, command execution.Command, output func([]byte)) (execution.CommandResult, error) {
	f.command = command
	if f.commandOutput != "" {
		output([]byte(f.commandOutput))
	} else {
		output([]byte("partial"))
	}
	return execution.CommandResult{}, f.executeErr
}
func (f *fakeEnvironment) ReadFile(_ context.Context, path string, _ int) ([]byte, error) {
	f.path = path
	return []byte("old"), f.fileErr
}
func (f *fakeEnvironment) WriteFile(_ context.Context, path string, _ []byte) error {
	f.path = path
	return f.fileErr
}
func (f *fakeEnvironment) List(_ context.Context, path string) ([]execution.FileEntry, error) {
	f.path = path
	return nil, f.fileErr
}

func TestFileToolsResolveAfterCDAndGrepFiltersPaths(t *testing.T) {
	env := &fakeEnvironment{}
	d := &Dispatcher{execution: env}
	d.spec.CWD = "/workspace/project"
	d.spec.RuntimeHome = "/home/oai"
	ctx := context.Background()
	d.write(ctx, "write", map[string]any{"path": "notes.txt", "content": "hello"})
	if env.path != "/workspace/project/notes.txt" {
		t.Fatalf("write path=%q", env.path)
	}
	d.readBytes(ctx, "notes.txt")
	if env.path != "/workspace/project/notes.txt" {
		t.Fatalf("read path=%q", env.path)
	}
	d.ls(ctx, "ls", map[string]any{"path": "."})
	if env.path != "/workspace/project" {
		t.Fatalf("list path=%q", env.path)
	}
	d.edit(ctx, "edit", map[string]any{"path": "notes.txt", "edits": []any{map[string]any{"old_text": "old", "new_text": "new"}}})
	if env.path != "/workspace/project/notes.txt" {
		t.Fatalf("edit path=%q", env.path)
	}
	env.commandOutput = "/workspace/project/notes.txt:1:needle\n/workspace/project/other.txt:1:needle\n"
	grepResult := d.grep(ctx, "grep", map[string]any{"pattern": "needle", "path": ".", "include": "notes"})
	if !strings.Contains(env.command.Text, "/workspace/project") || !strings.Contains(grepResult.Output, "notes.txt") || strings.Contains(grepResult.Output, "other.txt") {
		t.Fatalf("grep command=%q", env.command.Text)
	}
	if d.resolvePath("$HOME/file.txt") != "/home/oai/file.txt" {
		t.Fatal("home path was not expanded")
	}
	d.spec.PathNamespace = "native"
	d.spec.CWD = `C:\Users\alice\project`
	d.spec.RuntimeHome = `C:\Users\alice`
	if got := d.resolvePath(`notes.txt`); got != `C:\Users\alice\project\notes.txt` {
		t.Fatalf("windows path=%q", got)
	}
}
func (f *fakeEnvironment) Stat(context.Context, string) (execution.FileInfo, error) {
	return execution.FileInfo{}, f.fileErr
}

func TestDispatchExecutionUncertainty(t *testing.T) {
	for _, tc := range []struct {
		name        string
		err         error
		interrupted bool
		message     string
	}{
		{"confirmed timeout", context.DeadlineExceeded, false, "命令执行超时，已停止"},
		{"stop unconfirmed", execution.ErrStopUnconfirmed, true, ""},
		{"disconnected", execution.ErrDisconnected, true, ""},
		{"desktop deadline unknown", errors.Join(execution.ErrResultUnknown, context.DeadlineExceeded), false, "结果未知"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := &Dispatcher{execution: &fakeEnvironment{executeErr: tc.err}}
			result := d.command(context.Background(), "echo test", ".", time.Second)
			if result.Interrupted != tc.interrupted || result.IsError == tc.interrupted ||
				!strings.Contains(result.Output, tc.message) {
				t.Fatalf("unexpected command result: %+v", result)
			}
		})
	}
	d := &Dispatcher{execution: &fakeEnvironment{fileErr: errors.Join(execution.ErrDisconnected, errors.New("closed"))}}
	if result := d.write(context.Background(), "write", map[string]any{"path": "a", "content": "b"}); !result.Interrupted {
		t.Fatalf("unknown write result must interrupt: %+v", result)
	}
}
