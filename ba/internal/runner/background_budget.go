package runner

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

const BackgroundMaxConcurrent = 8
const BackgroundLogBudgetBytes int64 = 2 * 1024 * 1024 * 1024

// BackgroundBudgetLock serializes admission across sessions in one sandbox
// container. A persistent sandbox shares its user home between sessions.
func BackgroundBudgetLock(root string) (func(), error) {
	scope := backgroundBudgetScope(root)
	if err := os.MkdirAll(scope, 0700); err != nil {
		return nil, err
	}
	file, err := os.OpenFile(filepath.Join(scope, ".bg-budget.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err := unix.Flock(int(file.Fd()), unix.LOCK_EX); err != nil {
		file.Close()
		return nil, err
	}
	return func() { _ = unix.Flock(int(file.Fd()), unix.LOCK_UN); _ = file.Close() }, nil
}

func backgroundBudgetScope(root string) string {
	if filepath.Base(root) == "bg_logs" {
		return filepath.Dir(filepath.Dir(root))
	}
	return root
}

func backgroundBudgetRoots(root string) []string {
	if filepath.Base(root) != "bg_logs" {
		return []string{root}
	}
	entries, err := os.ReadDir(backgroundBudgetScope(root))
	if err != nil {
		return []string{root}
	}
	roots := make([]string, 0, len(entries))
	for _, entry := range entries {
		candidate := filepath.Join(backgroundBudgetScope(root), entry.Name(), "bg_logs")
		if entry.IsDir() {
			if info, err := os.Stat(candidate); err == nil && info.IsDir() {
				roots = append(roots, candidate)
			}
		}
	}
	if len(roots) == 0 {
		return []string{root}
	}
	return roots
}

// CheckBackgroundAdmission mirrors Python's per-container count and log cap.
// The new task is counted only on the second check, hence excludeTaskID.
func CheckBackgroundAdmission(root, excludeTaskID string) string {
	now := time.Now()
	running := 0
	var logBytes int64
	for _, sibling := range backgroundBudgetRoots(root) {
		entries, err := os.ReadDir(sibling)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if !entry.IsDir() || strings.HasPrefix(entry.Name(), ".") {
				continue
			}
			dir := filepath.Join(sibling, entry.Name())
			if info, err := os.Stat(filepath.Join(dir, "combined.log")); err == nil {
				logBytes += info.Size()
			}
			if entry.Name() == excludeTaskID && sibling == root {
				continue
			}
			file, err := os.Open(filepath.Join(dir, "meta.json"))
			if err != nil {
				continue
			}
			meta, readErr := io.ReadAll(io.LimitReader(file, 64*1024+1))
			_ = file.Close()
			if readErr != nil || len(meta) > 64*1024 {
				continue
			}
			var task struct {
				CreatedAt float64 `json:"created_at"`
			}
			if json.Unmarshal(meta, &task) != nil || task.CreatedAt <= 0 {
				continue
			}
			if _, err := os.Stat(filepath.Join(dir, "result.json")); err == nil {
				continue
			}
			if _, err := os.Stat(filepath.Join(dir, "result.synthesized.json")); err == nil {
				continue
			}
			if now.Sub(time.Unix(0, int64(task.CreatedAt*1e9))) > 30*time.Minute {
				continue
			}
			if _, err := os.Stat(filepath.Join(dir, "pgid")); err == nil || errors.Is(err, os.ErrNotExist) && now.Sub(time.Unix(0, int64(task.CreatedAt*1e9))) < 20*time.Second {
				running++
			}
		}
	}
	if running >= BackgroundMaxConcurrent {
		return "后台任务并发已达上限（8 个）。请先停止一个不再需要的任务，再启动新任务。"
	}
	if logBytes >= BackgroundLogBudgetBytes {
		return "后台任务日志总量已达上限（2048 MB）。请先停止并清理占用最大的任务。"
	}
	return ""
}
