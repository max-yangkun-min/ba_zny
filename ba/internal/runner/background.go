package runner

import (
	"bytes"
	"context"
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

// BackgroundTask is the durable index linking a sandbox completion to its
// owning session. It holds no credentials and lives below the shared workspace.
type BackgroundTask struct {
	SessionID     string  `json:"session_id"`
	UserID        string  `json:"user_id"`
	TaskID        string  `json:"task_id"`
	RunNonce      string  `json:"run_nonce"`
	SandboxID     string  `json:"sandbox_id,omitempty"`
	NodeID        string  `json:"node_id,omitempty"`
	Generation    int64   `json:"generation,omitempty"`
	HostRoot      string  `json:"host_root"`
	ContainerRoot string  `json:"container_root"`
	Command       string  `json:"command"`
	Description   string  `json:"description"`
	CWD           string  `json:"cwd"`
	CreatedAt     float64 `json:"created_at"`
	Replay        bool    `json:"replay,omitempty"`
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
		found, err := BackgroundTasksForSession(workspace, session.Name())
		if err == nil {
			tasks = append(tasks, found...)
		} else {
			logBackgroundError("read session index", BackgroundTask{SessionID: session.Name()}, err)
		}
	}
	return tasks, nil
}

func BackgroundTasksForSession(workspace, sid string) ([]BackgroundTask, error) {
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

func backgroundNotified(root *os.Root) (bool, error) {
	_, err := root.Stat("notified")
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}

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

func MarkBackgroundNotified(ctx context.Context, workspace string, task BackgroundTask, command BackgroundCommand) (err error) {
	defer func() {
		if err != nil {
			logBackgroundError("mark notified", task, err)
		}
	}()
	root, err := taskRoot(task)
	if err != nil {
		if command == nil {
			return err
		}
		_, err = remoteBackgroundFiles(ctx, task, command, true)
		return err
	}
	defer root.Close()
	var metadata backgroundMeta
	if !backgroundJSON(root, "meta.json", &metadata) || metadata.ID != task.TaskID || metadata.RunNonce != task.RunNonce {
		return errors.New("background task metadata changed")
	}
	if err := writeRootJSON(root, "notified", map[string]float64{"notified_at": float64(time.Now().UnixNano()) / 1e9}); err != nil {
		return err
	}
	pruneBackgroundTasks(workspace, task.HostRoot)
	pruneFinishedBackgroundDirs(task.HostRoot)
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
	if len(notified) <= BackgroundKeptTasks {
		return
	}
	sort.Slice(notified, func(i, j int) bool { return notified[i].at < notified[j].at })
	for _, old := range notified[:len(notified)-BackgroundKeptTasks] {
		if os.RemoveAll(filepath.Join(hostRoot, old.task.TaskID)) == nil {
			UnregisterBackgroundTask(workspace, old.task.SessionID, old.task.TaskID)
		}
	}
}

// pruneFinishedBackgroundDirs reclaims finished task directories across every
// session sharing this sandbox home. backgroundBudgetRoots is container-wide
// while pruneBackgroundTasks is per workspace, so without this the directories
// left behind by sessions that are no longer registered are never removed.
// Only tasks holding a terminal result are candidates; running tasks, which
// have neither result file, are always kept.
func pruneFinishedBackgroundDirs(root string) {
	type finishedTask struct {
		dir string
		at  float64
	}
	var finished []finishedTask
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
			if _, err := os.Stat(filepath.Join(dir, "result.json")); err != nil {
				if _, err := os.Stat(filepath.Join(dir, "result.synthesized.json")); err != nil {
					continue
				}
			}
			at := 0.0
			if data, err := os.ReadFile(filepath.Join(dir, "meta.json")); err == nil {
				var meta struct {
					CreatedAt float64 `json:"created_at"`
				}
				if json.Unmarshal(data, &meta) == nil {
					at = meta.CreatedAt
				}
			}
			finished = append(finished, finishedTask{dir, at})
		}
	}
	if len(finished) <= BackgroundKeptTasks {
		return
	}
	sort.Slice(finished, func(i, j int) bool { return finished[i].at > finished[j].at })
	for _, old := range finished[BackgroundKeptTasks:] {
		_ = os.RemoveAll(old.dir)
	}
}

func BackgroundPrompt(completion BackgroundCompletion) string {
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
	return fmt.Sprintf("<system-reminder>\n后台任务 %s 已完成：%s (%s) 日志: %s\n</system-reminder>",
		task.TaskID, summary, detail, filepath.ToSlash(filepath.Join(task.ContainerRoot, task.TaskID, "combined.log")))
}

func BackgroundPublic(completion BackgroundCompletion) map[string]any {
	task := completion.Task
	var failure any
	if completion.FailureReason != "" {
		failure = completion.FailureReason
	}
	var started, elapsed any
	if task.CreatedAt > 0 {
		started = task.CreatedAt
		end := task.CreatedAt
		if completion.EndedAt != nil {
			end = *completion.EndedAt
		} else if completion.Status == "running" || completion.Status == "starting" || completion.Status == "cancelling" {
			end = float64(time.Now().UnixNano()) / 1e9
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

func BackgroundInputPresent(entries []sessions.Entry, notificationID string) bool {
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
