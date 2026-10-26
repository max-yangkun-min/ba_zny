package tools

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type backgroundExecution struct{ command execution.Command }

type rejectedBackground struct {
	backgroundExecution
	code int
}

func (e *rejectedBackground) Execute(_ context.Context, command execution.Command, _ func([]byte)) (execution.CommandResult, error) {
	e.command = command
	return execution.CommandResult{ExitCode: &e.code}, nil
}

func TestBgBashReportsMissingSharedStorageAndRemovesFailedTask(t *testing.T) {
	root := filepath.Join(t.TempDir(), "bg_logs")
	exec := &rejectedBackground{code: 125}
	d := &Dispatcher{workspace: t.TempDir(), spec: serverapi.RunSpec{
		SessionID: "s1", UserID: "alice", CWD: "/root/workspace",
		BgHostRoot: root, BgContainerRoot: "/root/.blade/runtime/s1/bg_logs",
		BgWrapperPath: "/root/.blade/runtime/s1/supervisor/bg_wrapper.sh",
	}, execution: exec}
	result := d.bgBash(context.Background(), map[string]any{"command": "sleep 1", "description": "check shared background storage"})
	if !result.IsError || !strings.Contains(result.Output, "runner 与 BSS") {
		t.Fatalf("missing shared storage was hidden: %+v", result)
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "bg-") {
			t.Fatal("failed task left a directory")
		}
	}
}

func (*backgroundExecution) EnsureRunning(context.Context) error { return nil }
func (*backgroundExecution) Close() error                        { return nil }
func (e *backgroundExecution) Execute(_ context.Context, command execution.Command, _ func([]byte)) (execution.CommandResult, error) {
	e.command = command
	code := 0
	return execution.CommandResult{ExitCode: &code}, nil
}
func (*backgroundExecution) ReadFile(context.Context, string, int) ([]byte, error) {
	return nil, nil
}
func (*backgroundExecution) WriteFile(context.Context, string, []byte, ...string) error { return nil }
func (*backgroundExecution) List(context.Context, string) ([]execution.FileEntry, error) {
	return nil, nil
}
func (*backgroundExecution) Stat(context.Context, string) (execution.FileInfo, error) {
	return execution.FileInfo{}, nil
}

func TestBgBashRegistersControlFilesBeforeLaunch(t *testing.T) {
	workspace := t.TempDir()
	root := filepath.Join(t.TempDir(), "bg_logs")
	exec := &backgroundExecution{}
	d := &Dispatcher{workspace: workspace, spec: serverapi.RunSpec{
		SessionID: "s1", UserID: "alice",
		CWD: "/root/workspace", BgHostRoot: root, BgContainerRoot: "/var/blade/bg",
	}, execution: exec, env: map[string]string{"BLADE_APP_CONTEXT_FILE": "/runtime/app-cli/contexts/" + strings.Repeat("a", 64) + ".json", "PATH": "/runtime/app-cli/generations/" + strings.Repeat("b", 64) + "/bin:/usr/bin", "PRIVATE_TOKEN": "secret"}}
	result := d.bgBash(context.Background(), map[string]any{"command": "echo hello", "description": "greet"})
	if result.IsError || result.Interrupted {
		t.Fatalf("BgBash result: %+v", result)
	}
	var response struct {
		TaskID string `json:"task_id"`
	}
	if err := json.Unmarshal([]byte(result.Output), &response); err != nil || response.TaskID == "" {
		t.Fatalf("BgBash output: %s, %v", result.Output, err)
	}
	task, err := runner.ReadBackgroundTask(workspace, "s1", response.TaskID)
	if err != nil || task.Command != "echo hello" {
		t.Fatalf("task index: %+v, %v", task, err)
	}
	metadata, err := os.ReadFile(filepath.Join(root, response.TaskID, "meta.json"))
	var meta struct {
		AppResources map[string]string `json:"app_resources"`
	}
	if err != nil || json.Unmarshal(metadata, &meta) != nil || meta.AppResources["context_snapshot_id"] != strings.Repeat("a", 64) || meta.AppResources["cli_generation"] != strings.Repeat("b", 64) || strings.Contains(string(metadata), "secret") {
		t.Fatalf("resource metadata: %s %v", metadata, err)
	}

	if content, err := os.ReadFile(filepath.Join(root, response.TaskID, "cmd.sh")); err != nil || string(content) != "echo hello" {
		t.Fatalf("task command: %q, %v", content, err)
	}
	if _, err := os.Stat(filepath.Join(root, response.TaskID, "artifacts")); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(exec.command.Text, "_bg_wrapper.sh") || exec.command.Env["BLADE_BG_ROOT"] != "/var/blade/bg" {
		t.Fatalf("wrapper command: %+v", exec.command)
	}
}

func TestBgBashUsesSharedHomeWrapperForSandboxService(t *testing.T) {
	root := filepath.Join(t.TempDir(), "bg_logs")
	exec := &backgroundExecution{}
	wrapper := "/root/.blade/runtime/s1/supervisor/bg_wrapper.sh"
	d := &Dispatcher{workspace: t.TempDir(), spec: serverapi.RunSpec{
		SessionID: "s1", UserID: "alice",
		CWD: "/root/workspace", BgHostRoot: root,
		BgContainerRoot: "/root/.blade/runtime/s1/bg_logs", BgWrapperPath: wrapper,
	}, execution: exec}
	result := d.bgBash(context.Background(), map[string]any{"command": "sleep 1", "description": "test"})
	if result.IsError || !strings.Contains(exec.command.Text, "test -x "+wrapper) ||
		!strings.Contains(exec.command.Text, "setsid "+wrapper) {
		t.Fatalf("result=%+v launch=%q", result, exec.command.Text)
	}
}

func TestBgBashReturnsPythonLimitResultWithoutLaunching(t *testing.T) {
	workspace := t.TempDir()
	root := filepath.Join(t.TempDir(), "s1", "bg_logs")
	for i := 0; i < runner.BackgroundMaxConcurrent; i++ {
		dir := filepath.Join(root, "bg-"+string(rune('a'+i)))
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "meta.json"), []byte(fmt.Sprintf(`{"created_at":%d}`, time.Now().Unix())), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "pgid"), []byte("123"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	exec := &backgroundExecution{}
	d := &Dispatcher{workspace: workspace, spec: serverapi.RunSpec{SessionID: "s1", UserID: "alice",
		CWD: "/root/workspace", BgHostRoot: root, BgContainerRoot: "/var/blade/bg"}, execution: exec}
	result := d.bgBash(context.Background(), map[string]any{"description": "fixture command", "command": "sleep 1"})
	if !result.IsError || exec.command.Text != "" {
		t.Fatalf("result=%+v launch=%+v", result, exec.command)
	}
	var payload map[string]string
	if err := json.Unmarshal([]byte(result.Output), &payload); err != nil {
		t.Fatal(err)
	}
	if payload["error"] != "后台任务并发已达上限（8 个）。请先停止一个不再需要的任务，再启动新任务。" {
		t.Fatalf("payload=%v", payload)
	}
}
