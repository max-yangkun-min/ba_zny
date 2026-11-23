package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func backgroundFileFixture(t *testing.T) (string, BackgroundTask) {
	t.Helper()
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Append(context.Background(), sessions.Entry{Kind: "message", ID: "user-1", LoopName: "root",
		Message: json.RawMessage(`{"role":"user","content":"start task"}`)}); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(t.TempDir(), "bg_logs")
	if err := os.MkdirAll(filepath.Join(root, "bg-123"), 0700); err != nil {
		t.Fatal(err)
	}
	meta, _ := json.Marshal(map[string]any{"id": "bg-123", "run_nonce": "nonce", "command": "date", "created_at": 100.0})
	if err := os.WriteFile(filepath.Join(root, "bg-123", "meta.json"), meta, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "bg-123", "result.json"), []byte(`{"run_nonce":"nonce","exit_code":0,"ended_at":110}`), 0600); err != nil {
		t.Fatal(err)
	}
	task := BackgroundTask{SessionID: "s1", UserID: "alice", TaskID: "bg-123", RunNonce: "nonce",
		HostRoot: root, ContainerRoot: "/var/blade/bg", Command: "date", Description: "check time", CreatedAt: 100}
	if err := RegisterBackgroundTask(workspace, task); err != nil {
		t.Fatal(err)
	}
	return workspace, task
}

func TestBackgroundBudgetKillIsReportedAsFailed(t *testing.T) {
	_, task := backgroundFileFixture(t)
	dir := filepath.Join(task.HostRoot, task.TaskID)
	if err := os.Remove(filepath.Join(dir, "result.json")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "stop_request.json"), []byte(`{"reason":"log_budget"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "result.synthesized.json"), []byte(`{"run_nonce":"nonce","exit_code":null,"synthesized":true,"synthesized_reason":"killed_before_result","ended_at":120}`), 0600); err != nil {
		t.Fatal(err)
	}
	completion, notified, err := ObserveBackgroundTask(context.Background(), task, nil, true)
	if err != nil || notified || completion.Status != "failed" || completion.FailureReason != "log_budget_exceeded" {
		t.Fatalf("completion=%+v notified=%v err=%v", completion, notified, err)
	}
}

func TestNotifiedBackgroundTasksRetainLatestFifty(t *testing.T) {
	workspace, original := backgroundFileFixture(t)
	for i := 0; i < 51; i++ {
		id := fmt.Sprintf("task-%02d", i)
		dir := filepath.Join(original.HostRoot, id)
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
		task := original
		task.TaskID = id
		if err := RegisterBackgroundTask(workspace, task); err != nil {
			t.Fatal(err)
		}
		meta, _ := json.Marshal(backgroundMeta{ID: id, RunNonce: task.RunNonce})
		if err := os.WriteFile(filepath.Join(dir, "meta.json"), meta, 0600); err != nil {
			t.Fatal(err)
		}
		if err := MarkBackgroundNotified(context.Background(), workspace, task, nil); err != nil {
			t.Fatal(err)
		}
	}
	tasks, err := BackgroundTasks(workspace)
	if err != nil || len(tasks) != 51 {
		t.Fatalf("local retention left %d entries: %v", len(tasks), err)
	}

}

func TestBackgroundNotifiedStatError(t *testing.T) {
	_, task := backgroundFileFixture(t)
	if err := os.Symlink("notified", filepath.Join(task.HostRoot, task.TaskID, "notified")); err != nil {
		t.Fatal(err)
	}
	_, notified, err := ObserveBackgroundTask(context.Background(), task, nil, true)
	if err == nil || errors.Is(err, os.ErrNotExist) || notified {
		t.Fatalf("notified=%v err=%v", notified, err)
	}
}

func TestBackgroundObservationUsesRemoteFilesAndKeepsUnreachableUnknown(t *testing.T) {
	workspace, task := backgroundFileFixture(t)
	task.ContainerRoot, task.HostRoot = task.HostRoot, filepath.Join(workspace, "unmounted")
	task.SandboxID = "sandbox-node-a"
	remoteRoot := filepath.Join(task.ContainerRoot, task.TaskID)
	if err := os.Remove(filepath.Join(remoteRoot, "result.json")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(remoteRoot, "pgid"), []byte("123"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("the sandbox command fixture needs python3")
	}
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("the sandbox command fixture needs sh")
	}
	ctx := context.Background()
	command := func(ctx context.Context, script string) (string, error) {
		if strings.Contains(script, "/proc/") {
			return "", errors.New("sandbox disconnected while probing")
		}
		out, err := exec.CommandContext(ctx, "sh", "-c", script).CombinedOutput()
		return string(out), err
	}
	observation, marked, err := ObserveBackgroundTask(ctx, task, command, true)
	if err != nil || marked || observation.Status != "running" {
		t.Fatalf("lost was inferred from an unreachable probe: %+v %t %v", observation, marked, err)
	}
	if err := os.WriteFile(filepath.Join(remoteRoot, "result.json"), []byte(`{"run_nonce":"nonce","exit_code":0,"ended_at":124}`), 0600); err != nil {
		t.Fatal(err)
	}
	observation, marked, err = ObserveBackgroundTask(ctx, task, command, true)
	if err != nil || marked || observation.Status != "succeeded" {
		t.Fatalf("remote result ignored: %+v %t %v", observation, marked, err)
	}
	changed := task
	changed.RunNonce = "different"
	if _, _, err := ObserveBackgroundTask(ctx, changed, command, true); !errors.Is(err, ErrBackgroundIdentity) {
		t.Fatalf("remote nonce mismatch: %v", err)
	}
	localTask := task
	localTask.HostRoot = t.TempDir()
	localDir := filepath.Join(localTask.HostRoot, task.TaskID)
	if err := os.Mkdir(localDir, 0700); err != nil {
		t.Fatal(err)
	}
	metadata, err := os.ReadFile(filepath.Join(remoteRoot, "meta.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(localDir, "meta.json"), metadata, 0600); err != nil {
		t.Fatal(err)
	}
	if err := MarkBackgroundNotified(ctx, workspace, localTask, command); err != nil {
		t.Fatal(err)
	}
	if _, marked, err = ObserveBackgroundTask(ctx, localTask, func(context.Context, string) (string, error) {
		t.Fatal("notification scan reread a marked task")
		return "", nil
	}, false); err != nil || !marked {
		t.Fatalf("local marker ignored by notification scan: %t %v", marked, err)
	}
	observation, marked, err = ObserveBackgroundTask(ctx, localTask, command, true)
	if err != nil || !marked || observation.Status != "succeeded" {
		t.Fatalf("local marker hid remote result: %+v %t %v", observation, marked, err)
	}
	if err := MarkBackgroundNotified(ctx, workspace, task, command); err != nil {
		t.Fatal(err)
	}
	_, marked, err = ObserveBackgroundTask(ctx, task, command, true)
	if err != nil || !marked {
		t.Fatalf("remote marker missing: %t %v", marked, err)
	}
	if _, err := ReadBackgroundTask(workspace, task.SessionID, task.TaskID); err != nil {
		t.Fatalf("local mount failure destroyed the task index: %v", err)
	}
}

func TestPendingBackgroundChecksWrapperForTaskWithoutSandboxBinding(t *testing.T) {
	workspace, task := backgroundFileFixture(t)
	dir := filepath.Join(task.HostRoot, task.TaskID)
	if err := os.Remove(filepath.Join(dir, "result.json")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "pgid"), []byte("123"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, output string
		publish      bool
		err          error
		pending      bool
	}{
		{name: "exited", output: "mismatch"},
		{name: "missing sandbox", err: ErrBackgroundSandboxGone},
		{name: "live", output: "match", pending: true},
		{name: "finished while probing", output: "mismatch", publish: true, pending: true},
		{name: "unreachable", err: errors.New("BSS unavailable"), pending: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pending, err := HasPendingBackground(context.Background(), workspace, task.SessionID, func(indexed BackgroundTask) BackgroundCommand {
				if indexed.RunNonce != task.RunNonce {
					t.Fatalf("wrong task: %+v", indexed)
				}
				return func(_ context.Context, cmd string) (string, error) {
					if !strings.Contains(cmd, "bg-123 nonce") {
						t.Fatalf("probe missing wrapper identity: %s", cmd)
					}
					if tc.publish {
						if err := os.WriteFile(filepath.Join(dir, "result.json"), []byte(`{"run_nonce":"nonce","exit_code":0}`), 0600); err != nil {
							t.Fatal(err)
						}
						t.Cleanup(func() {
							if err := os.Remove(filepath.Join(dir, "result.json")); err != nil {
								t.Error(err)
							}
						})
					}
					return tc.output, tc.err
				}
			})
			if err != nil || pending != tc.pending {
				t.Fatalf("pending=%v, err=%v, want pending=%v", pending, err, tc.pending)
			}
		})
	}
}
