package compaction

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

type failureState struct {
	ConsecutiveFailures int     `json:"consecutive_failures"`
	LastFailureAt       *string `json:"last_failure_at"`
}

func failureStatePath(workspace, sessionID string) string {
	return filepath.Join(workspace, sessionID, "compaction_state.json")
}

func nextFailureCount(path string) (int, error) {
	var state failureState
	raw, err := os.ReadFile(path)
	if err != nil && !os.IsNotExist(err) {
		return 0, err
	}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &state) // Corrupt state starts a fresh count, as in Python.
	}
	count := max(0, state.ConsecutiveFailures) + 1
	now := time.Now().UTC().Format(time.RFC3339Nano)
	return count, writeFailureState(path, failureState{ConsecutiveFailures: count, LastFailureAt: &now})
}

func resetFailureCount(path string) error {
	return writeFailureState(path, failureState{})
}

func writeFailureState(path string, state failureState) error {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	raw, err := json.Marshal(state)
	if err != nil {
		return err
	}
	temp := filepath.Join(filepath.Dir(path), ".compaction_state.json."+newID()+".tmp")
	if err := os.WriteFile(temp, raw, 0600); err != nil {
		return err
	}
	if err := os.Rename(temp, path); err != nil {
		_ = os.Remove(temp)
		return err
	}
	return nil
}

func commitTruncationFallback(ctx context.Context, branchTip, id, trigger, startedAt string,
	started time.Time, before int, startID, endID string, failures int, supportsVision bool, archive *archivePlan,
	writer Writer, statePath string) (string, error) {
	reason := fmt.Sprintf("摘要连续 %d 次生成失败", failures)
	summary := fmt.Sprintf("早期对话未能生成摘要（%s），已从当前上下文移除；原始记录仍保留在会话历史中", reason)
	if len(archive.files) > 0 {
		summary += "。对话原文与工具结果可按路径读取，请读取原文后继续用户任务：\n"
		for _, file := range archive.files {
			summary += "- " + file.RelativePath + "\n"
		}
	}
	content := "<compaction-summary>\n" + summary + "\n</compaction-summary>"
	after := roughTokensWithVision([]item{{message: map[string]any{"role": "user", "content": content}}}, supportsVision)
	saved := 0.0
	if before > 0 {
		saved = 1 - float64(after)/float64(before)
	}
	data, _ := json.Marshal(map[string]any{
		"compaction_id": id, "archive_dir": archive.display, "archived_files": archive.files,
		"archived_tool_calls": archive.calls,
		"summary_range":       map[string]string{"start_entry_id": startID, "end_entry_id": endID},
		"tokens_before":       before, "tokens_after": after, "saved_ratio": saved,
		"trigger": trigger, "fallback_applied": true, "fallback_reason": reason,
		"started_at": startedAt, "duration_ms": time.Since(started).Milliseconds(),
	})
	message, _ := json.Marshal(map[string]string{"role": "user", "content": content})
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if err := archive.commit(); err != nil {
		return "", err
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if err := resetFailureCount(statePath); err != nil {
		return "", err
	}
	written, err := writer.Append(ctx, sessions.Entry{Kind: "compaction", ID: "compact-" + id,
		ParentID: branchTip, LoopName: "root", Message: message,
		Extra: map[string]json.RawMessage{"data": data}})
	if err != nil {
		return "", err
	}
	return written.ID, nil
}
