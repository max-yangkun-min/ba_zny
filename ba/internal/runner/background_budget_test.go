package runner

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func budgetTask(t *testing.T, root string, id int, age time.Duration, done bool) string {
	t.Helper()
	dir := filepath.Join(root, fmt.Sprintf("bg-%d", id))
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	meta, _ := json.Marshal(map[string]any{"created_at": float64(time.Now().Add(-age).UnixNano()) / 1e9})
	if err := os.WriteFile(filepath.Join(dir, "meta.json"), meta, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "pgid"), []byte("123"), 0600); err != nil {
		t.Fatal(err)
	}
	if done {
		if err := os.WriteFile(filepath.Join(dir, "result.json"), []byte(`{}`), 0600); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func TestBackgroundBudgetAcrossSessions(t *testing.T) {
	home := t.TempDir()
	first := filepath.Join(home, "s1", "bg_logs")
	second := filepath.Join(home, "s2", "bg_logs")
	for _, root := range []string{first, second} {
		if err := os.MkdirAll(root, 0700); err != nil {
			t.Fatal(err)
		}
	}
	for id := range 4 {
		budgetTask(t, first, id, time.Minute, false)
	}
	for id := 4; id < 8; id++ {
		budgetTask(t, second, id, time.Minute, false)
	}
	if got := CheckBackgroundAdmission(second, ""); got != "后台任务并发已达上限（8 个）。请先停止一个不再需要的任务，再启动新任务。" {
		t.Fatalf("concurrency limit: %q", got)
	}
	if got := CheckBackgroundAdmission(second, "bg-7"); got != "" {
		t.Fatalf("post-launch allowance: %q", got)
	}
	if err := os.WriteFile(filepath.Join(first, "bg-0", "result.json"), []byte(`{}`), 0600); err != nil {
		t.Fatal(err)
	}
	if got := CheckBackgroundAdmission(second, ""); got != "" {
		t.Fatalf("completed task counted: %q", got)
	}
}

func TestBackgroundBudgetCountsRetainedLogs(t *testing.T) {
	root := filepath.Join(t.TempDir(), "s1", "bg_logs")
	dir := budgetTask(t, root, 1, time.Minute, true)
	file, err := os.Create(filepath.Join(dir, "combined.log"))
	if err != nil {
		t.Fatal(err)
	}
	if err := file.Truncate(BackgroundLogBudgetBytes); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	if got := CheckBackgroundAdmission(root, ""); got != "后台任务日志总量已达上限（2048 MB）。请先停止并清理占用最大的任务。" {
		t.Fatalf("log limit: %q", got)
	}
}

func TestBackgroundBudgetExpiresUnverifiedOwnTasks(t *testing.T) {
	root := filepath.Join(t.TempDir(), "s1", "bg_logs")
	for id := range 8 {
		budgetTask(t, root, id, 31*time.Minute, false)
	}
	if got := CheckBackgroundAdmission(root, ""); got != "" {
		t.Fatalf("stale own tasks consumed all slots: %q", got)
	}
}
