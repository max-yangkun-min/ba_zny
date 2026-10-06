package runner

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

var ErrBackgroundPending = errors.New("background notification needs retry")

// BackgroundTask is the durable index linking a sandbox completion to its
// owning session. It holds no credentials and lives below the shared workspace.
type BackgroundTask struct {
	SessionID     string  `json:"session_id"`
	UserID        string  `json:"user_id"`
	TaskID        string  `json:"task_id"`
	RunNonce      string  `json:"run_nonce"`
	HostRoot      string  `json:"host_root"`
	ContainerRoot string  `json:"container_root"`
	Command       string  `json:"command"`
	Description   string  `json:"description"`
	CWD           string  `json:"cwd"`
	CreatedAt     float64 `json:"created_at"`
}

type BackgroundCompletion struct {
	Task          BackgroundTask
	Status        string
	ExitCode      *int
	FailureReason string
	EndedAt       *float64
}

func safeBackgroundID(value string) bool {
	if value == "" || value == "." || value == ".." || len(value) > 128 {
		return false
	}
	for _, c := range value {
		if c != '-' && c != '_' && c != ':' && (c < '0' || c > '9') && (c < 'a' || c > 'z') && (c < 'A' || c > 'Z') {
			return false
		}
	}
	return true
}

func backgroundIndex(workspace string) (*os.Root, error) {
	base := filepath.Join(workspace, ".runner-background")
	if err := os.MkdirAll(base, 0700); err != nil {
		return nil, err
	}
	return os.OpenRoot(base)
}

func writeRootJSON(root *os.Root, name string, value any) error {
	encoded, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return writeRootBytes(root, name, encoded)
}

func writeRootBytes(root *os.Root, name string, data []byte) error {
	tmp := name + ".tmp"
	file, err := root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0600)
	if err != nil {
		return err
	}
	_, err = file.Write(data)
	if err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return renameBackgroundFile(root, tmp, name)
}

func RegisterBackgroundTask(workspace string, task BackgroundTask) error {
	if !safeBackgroundID(task.SessionID) || !safeBackgroundID(task.TaskID) || task.UserID == "" || task.RunNonce == "" || task.HostRoot == "" || task.ContainerRoot == "" {
		return errors.New("invalid background task index")
	}
	index, err := backgroundIndex(workspace)
	if err != nil {
		return err
	}
	defer index.Close()
	if err := index.Mkdir(task.SessionID, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	return writeRootJSON(index, task.SessionID+"/"+task.TaskID+".json", task)
}

func UnregisterBackgroundTask(workspace, sid, taskID string) {
	if !safeBackgroundID(sid) || !safeBackgroundID(taskID) {
		return
	}
	index, err := backgroundIndex(workspace)
	if err != nil {
		return
	}
	defer index.Close()
	_ = index.Remove(sid + "/" + taskID + ".json")
}

func ReadBackgroundTask(workspace, sid, taskID string) (BackgroundTask, error) {
	if !safeBackgroundID(sid) || !safeBackgroundID(taskID) {
		return BackgroundTask{}, errors.New("invalid background task ID")
	}
	index, err := backgroundIndex(workspace)
	if err != nil {
		return BackgroundTask{}, err
	}
	defer index.Close()
	file, err := index.Open(sid + "/" + taskID + ".json")
	if err != nil {
		return BackgroundTask{}, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, 64*1024+1))
	if err != nil {
		return BackgroundTask{}, err
	}
	if len(data) > 64<<10 {
		return BackgroundTask{}, errors.New("background index too large")
	}
	var task BackgroundTask
	if err := json.Unmarshal(data, &task); err != nil {
		return BackgroundTask{}, err
	}
	if task.SessionID != sid || task.TaskID != taskID || task.RunNonce == "" || task.HostRoot == "" {
		return BackgroundTask{}, errors.New("background index mismatch")
	}
	if dir, err := taskRoot(task); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			UnregisterBackgroundTask(workspace, sid, taskID)
		}
		return BackgroundTask{}, err
	} else {
		_ = dir.Close()
	}
	return task, nil
}

func BackgroundTasks(workspace string) ([]BackgroundTask, error) {
	index, err := backgroundIndex(workspace)
	if err != nil {
		return nil, err
	}
	defer index.Close()
	folder, err := index.Open(".")
	if err != nil {
		return nil, err
	}
	sessions, err := folder.ReadDir(-1)
	folder.Close()
	if err != nil {
		return nil, err
	}
	var tasks []BackgroundTask
	for _, session := range sessions {
		if !session.IsDir() || !safeBackgroundID(session.Name()) {
			continue
		}
		found, err := backgroundTasksForSession(workspace, session.Name())
		if err == nil {
			tasks = append(tasks, found...)
		} else {
			logBackgroundError("read session index", BackgroundTask{SessionID: session.Name()}, err)
		}
	}
	return tasks, nil
}

func backgroundTasksForSession(workspace, sid string) ([]BackgroundTask, error) {
	if !safeBackgroundID(sid) {
		return nil, errors.New("invalid session ID")
	}
	index, err := backgroundIndex(workspace)
	if err != nil {
		return nil, err
	}
	defer index.Close()
	folder, err := index.Open(sid)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	entries, err := folder.ReadDir(-1)
	folder.Close()
	if err != nil {
		return nil, err
	}
	var tasks []BackgroundTask
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		id := strings.TrimSuffix(entry.Name(), ".json")
		if task, err := ReadBackgroundTask(workspace, sid, id); err == nil {
			tasks = append(tasks, task)
		} else {
			logBackgroundError("read task index", BackgroundTask{SessionID: sid, TaskID: id}, err)
		}
	}
	return tasks, nil
}

func BackgroundNotificationID(task BackgroundTask) string { return task.TaskID + ":" + task.RunNonce }
func BackgroundRunID(task BackgroundTask) string {
	digest := sha256.Sum256([]byte(task.SessionID + ":" + BackgroundNotificationID(task)))
	return "bg:" + hex.EncodeToString(digest[:16])
}

func taskRoot(task BackgroundTask) (*os.Root, error) {
	if !safeBackgroundID(task.TaskID) {
		return nil, errors.New("invalid background task ID")
	}
	root, err := os.OpenRoot(task.HostRoot)
	if err != nil {
		return nil, err
	}
	dir, err := root.OpenRoot(task.TaskID)
	root.Close()
	return dir, err
}

func readSmall(root *os.Root, name string) ([]byte, error) {
	file, err := root.Open(name)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > 64<<10 {
		return nil, errors.New("invalid background control file")
	}
	data := make([]byte, info.Size())
	_, err = io.ReadFull(file, data)
	return data, err
}

// backgroundNotified distinguishes a missing marker from an unreadable one.
func backgroundNotified(root *os.Root) (bool, error) {
	_, err := root.Stat("notified")
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}

// loggedBackgroundErrors keeps the scanner, which runs every few seconds, from
// repeating the same warning for a task that stays broken.
var loggedBackgroundErrors sync.Map

func logBackgroundError(operation string, task BackgroundTask, err error) {
	key := operation + "\x00" + task.SessionID + "\x00" + task.TaskID + "\x00" + err.Error()
	if _, seen := loggedBackgroundErrors.LoadOrStore(key, struct{}{}); seen {
		return
	}
	slog.Warn("background notification failed", "operation", operation,
		"session_id", task.SessionID, "task_id", task.TaskID,
		"notification_id", BackgroundNotificationID(task),
		"error_type", fmt.Sprintf("%T", err), "error", err)
}

func CheckBackgroundTask(task BackgroundTask) (BackgroundCompletion, bool, error) {
	return checkBackgroundTask(task, false)
}

func checkBackgroundTask(task BackgroundTask, ignoreNotified bool) (BackgroundCompletion, bool, error) {
	root, err := taskRoot(task)
	if err != nil {
		return BackgroundCompletion{}, false, err
	}
	defer root.Close()
	notified, err := backgroundNotified(root)
	if err != nil {
		return BackgroundCompletion{}, false, err
	}
	if notified && !ignoreNotified {
		return BackgroundCompletion{}, false, nil
	}
	meta, err := readSmall(root, "meta.json")
	if err != nil {
		return BackgroundCompletion{}, false, err
	}
	var metadata struct {
		ID       string `json:"id"`
		RunNonce string `json:"run_nonce"`
	}
	if json.Unmarshal(meta, &metadata) != nil || metadata.ID != task.TaskID || metadata.RunNonce != task.RunNonce {
		return BackgroundCompletion{}, false, errors.New("background task metadata changed")
	}
	data, err := readSmall(root, "result.json")
	if errors.Is(err, os.ErrNotExist) {
		data, err = readSmall(root, "result.synthesized.json")
	}
	if errors.Is(err, os.ErrNotExist) {
		if _, pgidErr := root.Stat("pgid"); errors.Is(pgidErr, os.ErrNotExist) &&
			task.CreatedAt > 0 && time.Since(time.Unix(0, int64(task.CreatedAt*1e9))) >= 20*time.Second {
			return BackgroundCompletion{Task: task, Status: "failed", FailureReason: "start_failed"}, true, nil
		}
		if task.CreatedAt > 0 && time.Since(time.Unix(0, int64(task.CreatedAt*1e9))) >= 30*time.Minute {
			status := "lost"
			if _, stopErr := root.Stat("stop_request.json"); stopErr == nil {
				status = "cancelled"
			}
			return BackgroundCompletion{Task: task, Status: status}, true, nil
		}
		return BackgroundCompletion{}, false, nil
	}
	if err != nil {
		return BackgroundCompletion{}, false, err
	}
	var result struct {
		RunNonce          string   `json:"run_nonce"`
		ExitCode          *int     `json:"exit_code"`
		SignalForwarded   bool     `json:"signal_forwarded"`
		Synthesized       bool     `json:"synthesized"`
		SynthesizedStatus string   `json:"synthesized_status"`
		EndedAt           *float64 `json:"ended_at"`
	}
	if json.Unmarshal(data, &result) != nil || result.RunNonce != task.RunNonce {
		return BackgroundCompletion{}, false, errors.New("invalid background result")
	}
	completion := BackgroundCompletion{Task: task, ExitCode: result.ExitCode, EndedAt: result.EndedAt}
	if result.ExitCode != nil && *result.ExitCode == 0 {
		completion.Status = "succeeded"
	} else if result.Synthesized {
		if result.SynthesizedStatus == "failed" {
			completion.Status, completion.FailureReason = "failed", "start_failed"
		} else if result.SynthesizedStatus != "" {
			completion.Status = result.SynthesizedStatus
		} else {
			stop, stopErr := readSmall(root, "stop_request.json")
			if stopErr != nil {
				return BackgroundCompletion{}, false, nil
			}
			var request struct {
				Reason string `json:"reason"`
			}
			_ = json.Unmarshal(stop, &request)
			if request.Reason == "log_budget" {
				completion.Status, completion.FailureReason = "failed", "log_budget_exceeded"
			} else {
				completion.Status = "cancelled"
			}
		}
	} else if result.SignalForwarded {
		stop, stopErr := readSmall(root, "stop_request.json")
		if stopErr == nil {
			var request struct {
				Reason string `json:"reason"`
			}
			_ = json.Unmarshal(stop, &request)
			if request.Reason == "log_budget" {
				completion.FailureReason = "log_budget_exceeded"
			} else {
				completion.Status = "cancelled"
			}
		}
		if completion.Status == "" {
			completion.Status = "failed"
		}
	} else {
		completion.Status = "failed"
	}
	return completion, true, nil
}

func MarkBackgroundNotified(workspace string, task BackgroundTask) (err error) {
	defer func() {
		if err != nil {
			logBackgroundError("mark notified", task, err)
		}
	}()
	root, err := taskRoot(task)
	if err != nil {
		return err
	}
	defer root.Close()
	if err := writeRootJSON(root, "notified", map[string]float64{"notified_at": float64(time.Now().UnixNano()) / 1e9}); err != nil {
		return err
	}
	pruneBackgroundTasks(workspace, task.HostRoot)
	return nil
}

func pruneBackgroundTasks(workspace, hostRoot string) {
	tasks, err := BackgroundTasks(workspace)
	if err != nil {
		return
	}
	type notifiedTask struct {
		task BackgroundTask
		at   float64
	}
	var notified []notifiedTask
	for _, task := range tasks {
		if task.HostRoot != hostRoot {
			continue
		}
		root, err := taskRoot(task)
		if err != nil {
			continue
		}
		data, err := readSmall(root, "notified")
		_ = root.Close()
		if err != nil {
			if !errors.Is(err, os.ErrNotExist) {
				logBackgroundError("read notified for pruning", task, err)
			}
			continue
		}
		var marker struct {
			At float64 `json:"notified_at"`
		}
		if json.Unmarshal(data, &marker) == nil {
			notified = append(notified, notifiedTask{task, marker.At})
		}
	}
	if len(notified) <= 50 {
		return
	}
	sort.Slice(notified, func(i, j int) bool { return notified[i].at < notified[j].at })
	for _, old := range notified[:len(notified)-50] {
		if os.RemoveAll(filepath.Join(hostRoot, old.task.TaskID)) == nil {
			UnregisterBackgroundTask(workspace, old.task.SessionID, old.task.TaskID)
		}
	}
}

func persistStartFailure(task BackgroundTask) error {
	root, err := taskRoot(task)
	if err != nil {
		return err
	}
	defer root.Close()
	return writeRootJSON(root, "result.synthesized.json", map[string]any{
		"run_nonce": task.RunNonce, "exit_code": nil, "ended_at": float64(time.Now().UnixNano()) / 1e9,
		"signal_forwarded": false, "synthesized": true,
		"synthesized_reason": "start_failed", "synthesized_status": "failed",
	})
}

func BackgroundPrompt(completion BackgroundCompletion) string {
	return BackgroundPromptMany([]BackgroundCompletion{completion})
}

func BackgroundPromptMany(completions []BackgroundCompletion) string {
	lines := []string{"<system-reminder>", "以下后台任务已完成："}
	for _, completion := range completions {
		task := completion.Task
		summary := strings.TrimSpace(task.Description)
		if summary == "" {
			summary = strings.TrimSpace(task.Command)
		}
		if summary == "" {
			summary = task.TaskID
		}
		detail := completion.Status
		if completion.FailureReason != "" {
			detail += ": " + completion.FailureReason
		}
		if completion.ExitCode != nil {
			detail += fmt.Sprintf("，退出码 %d", *completion.ExitCode)
		}
		lines = append(lines, "- "+task.TaskID+": "+summary+" ("+detail+") 日志: "+filepath.ToSlash(filepath.Join(task.ContainerRoot, task.TaskID, "combined.log")))
	}
	return strings.Join(append(lines, "</system-reminder>"), "\n")
}

func backgroundPublic(completion BackgroundCompletion) map[string]any {
	task := completion.Task
	var failure any
	if completion.FailureReason != "" {
		failure = completion.FailureReason
	}
	var started, elapsed any
	if task.CreatedAt > 0 {
		started = task.CreatedAt
		end := float64(time.Now().UnixNano()) / 1e9
		if completion.EndedAt != nil {
			end = *completion.EndedAt
		}
		elapsed = math.RoundToEven(max(end-task.CreatedAt, 0)*10) / 10
	}
	preview, lineCount := backgroundLogSummary(task)
	return map[string]any{
		"id": task.TaskID, "task_id": task.TaskID, "command": task.Command,
		"description": task.Description, "owner": nil, "status": completion.Status,
		"failure_reason": failure, "exit_code": completion.ExitCode,
		"started_at": started, "finished_at": completion.EndedAt,
		"elapsed_seconds":    elapsed,
		"log_path":           filepath.ToSlash(filepath.Join(task.ContainerRoot, task.TaskID, "combined.log")),
		"output_lines_count": lineCount, "output_preview": preview,
	}
}

func backgroundLogSummary(task BackgroundTask) ([]string, int) {
	root, err := taskRoot(task)
	if err != nil {
		return []string{}, 0
	}
	defer root.Close()
	file, err := root.Open("combined.log")
	if err != nil {
		return []string{}, 0
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return []string{}, 0
	}
	count := 0
	buffer := make([]byte, 1<<20)
	for {
		n, readErr := file.Read(buffer)
		count += bytes.Count(buffer[:n], []byte{'\n'})
		if readErr != nil {
			break
		}
	}
	window := int64(5 * 4096)
	start := max(info.Size()-window, 0)
	tail := make([]byte, min(info.Size()-start, window))
	_, _ = file.ReadAt(tail, start)
	if start > 0 {
		if cut := bytes.IndexByte(tail, '\n'); cut >= 0 {
			tail = tail[cut+1:]
		}
	}
	lines := strings.Split(strings.ReplaceAll(strings.ToValidUTF8(string(tail), "�"), "\r\n", "\n"), "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	if len(lines) > 5 {
		lines = lines[len(lines)-5:]
	}
	return lines, count
}

func backgroundInputPresent(entries []sessions.Entry, notificationID string) bool {
	for _, entry := range entries {
		if entry.Kind != "message" {
			continue
		}
		var value string
		_ = json.Unmarshal(entry.Extra["notification_id"], &value)
		if value == notificationID {
			return true
		}
		var values []string
		_ = json.Unmarshal(entry.Extra["notification_ids"], &values)
		for _, id := range values {
			if id == notificationID {
				return true
			}
		}
	}
	return false
}

// appendBackgroundInput must run while the session writer is held. It repairs
// the crash window between run_start and the wake message before marking the
// task notified, and is safe to repeat for an already-written input.
func appendBackgroundInput(ctx context.Context, writer *sessions.Writer, workspace string, req RunRequest) (*sessions.Entry, error) {
	task, err := ReadBackgroundTask(workspace, req.SessionID, req.BackgroundTaskID)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrBackgroundPending, err)
	}
	if req.RunID != BackgroundRunID(task) || req.UserID != task.UserID || req.NotificationID != BackgroundNotificationID(task) {
		return nil, errors.New("background run does not match notification")
	}
	return appendTaskInput(ctx, writer, workspace, task)
}

func appendTaskInput(ctx context.Context, writer *sessions.Writer, workspace string, task BackgroundTask) (*sessions.Entry, error) {
	notificationID := BackgroundNotificationID(task)
	entries, err := writer.Entries()
	if err != nil {
		return nil, err
	}
	var written *sessions.Entry
	if !backgroundInputPresent(entries, notificationID) {
		completion, ready, err := checkBackgroundTask(task, true)
		if err != nil || !ready {
			return nil, fmt.Errorf("%w: completion unavailable: %v", ErrBackgroundPending, err)
		}
		if completion.FailureReason == "start_failed" {
			if err := persistStartFailure(task); err != nil {
				return nil, fmt.Errorf("%w: %v", ErrBackgroundPending, err)
			}
		}
		history, err := sessions.ReadRootHistoryAt(workspace, task.SessionID)
		if err != nil {
			return nil, err
		}
		message, _ := json.Marshal(map[string]any{"role": "user", "content": BackgroundPrompt(completion),
			"_display_content": BackgroundPrompt(completion), "_start_reason": "background-completion"})
		idBytes, _ := json.Marshal(notificationID)
		public, _ := json.Marshal([]map[string]any{backgroundPublic(completion)})
		digest := sha256.Sum256([]byte(task.SessionID + ":" + notificationID))
		entry := sessions.Entry{Kind: "message", ID: "bg:" + hex.EncodeToString(digest[:16]), ParentID: history.ActiveBranch,
			LoopName: "root", Timestamp: time.Now().UTC().Format(time.RFC3339Nano), Message: message,
			Extra: map[string]json.RawMessage{"notification_id": idBytes, "background_tasks": public}}
		appended, err := writer.Append(ctx, entry)
		if err != nil {
			return nil, err
		}
		written = &appended
	}
	if err := MarkBackgroundNotified(workspace, task); err != nil {
		return written, fmt.Errorf("%w: %v", ErrBackgroundPending, err)
	}
	return written, nil
}

func (h *RunHandle) TakeBackgroundNotifications(ctx context.Context, workspace, sessionID string) (written []sessions.Entry, err error) {
	defer func() {
		if err != nil {
			logBackgroundError("take notifications", BackgroundTask{SessionID: sessionID}, err)
		}
	}()
	tasks, err := backgroundTasksForSession(workspace, sessionID)
	if err != nil {
		return nil, err
	}
	entries, err := h.writer.Entries()
	if err != nil {
		return nil, err
	}
	var completions []BackgroundCompletion
	var pending []BackgroundTask
	for _, task := range tasks {
		if task.SessionID != sessionID {
			continue
		}
		completion, ready, err := CheckBackgroundTask(task)
		if err != nil {
			logBackgroundError("consume completion", task, err)
		}
		if err != nil || !ready {
			continue
		}
		if !backgroundInputPresent(entries, BackgroundNotificationID(task)) {
			if completion.FailureReason == "start_failed" {
				if err := persistStartFailure(task); err != nil {
					return nil, err
				}
			}
			completions = append(completions, completion)
		}
		pending = append(pending, task)
	}
	if len(completions) > 0 {
		history, err := sessions.ReadRootHistoryAt(workspace, sessionID)
		if err != nil {
			return nil, err
		}
		prompt := BackgroundPromptMany(completions)
		message, _ := json.Marshal(map[string]any{"role": "user", "content": prompt,
			"_display_content": prompt, "_start_reason": "background-completion"})
		ids := make([]string, 0, len(completions))
		for _, completion := range completions {
			ids = append(ids, BackgroundNotificationID(completion.Task))
		}
		idBytes, _ := json.Marshal(ids)
		public := make([]map[string]any, 0, len(completions))
		for _, completion := range completions {
			public = append(public, backgroundPublic(completion))
		}
		publicBytes, _ := json.Marshal(public)
		digest := sha256.Sum256([]byte(sessionID + ":" + strings.Join(ids, ":")))
		entry, err := h.writer.Append(ctx, sessions.Entry{Kind: "message", ID: "bg:" + hex.EncodeToString(digest[:16]), ParentID: history.ActiveBranch,
			LoopName: "root", Timestamp: time.Now().UTC().Format(time.RFC3339Nano), Message: message,
			Extra: map[string]json.RawMessage{"notification_ids": idBytes, "background_tasks": publicBytes}})
		if err != nil {
			return nil, err
		}
		written = append(written, entry)
	}
	for _, task := range pending {
		if err := MarkBackgroundNotified(workspace, task); err != nil {
			return written, err
		}
	}
	return written, nil
}
