package runner

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"golang.org/x/text/encoding/unicode"
	"io"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

// BackgroundCommand runs against one readonly-resolved sandbox binding.
type BackgroundCommand func(context.Context, string) (string, error)
type BackgroundService struct {
	Root          string
	ContainerRoot string
	Command       BackgroundCommand
}
type backgroundMeta struct {
	ID          string  `json:"id"`
	Command     string  `json:"command"`
	Description string  `json:"description"`
	CWD         string  `json:"cwd"`
	RunNonce    string  `json:"run_nonce"`
	Owner       *string `json:"owner"`
	CreatedAt   float64 `json:"created_at"`
}
type backgroundResult struct {
	RunNonce        string   `json:"run_nonce"`
	ExitCode        *int     `json:"exit_code"`
	SignalForwarded bool     `json:"signal_forwarded"`
	EndedAt         *float64 `json:"ended_at"`
	Synthesized     bool     `json:"synthesized"`
	Status          string   `json:"synthesized_status"`
}
type backgroundSnapshot struct {
	Meta                  backgroundMeta
	Result                *backgroundResult
	Status, Failure, Stop string
	PGID                  int
}

func (s backgroundSnapshot) terminal() bool {
	return s.Status != "starting" && s.Status != "running" && s.Status != "cancelling"
}
func backgroundJSON(root *os.Root, name string, value any) bool {
	data, err := readSmall(root, name)
	return err == nil && strings.HasPrefix(strings.TrimSpace(string(data)), "{") && json.Unmarshal(data, value) == nil
}
func (s BackgroundService) task(id string) (*os.Root, error) {
	if !safeBackgroundID(id) {
		return nil, os.ErrNotExist
	}
	root, err := os.OpenRoot(s.Root)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	return root.OpenRoot(id)
}
func (s BackgroundService) snapshot(id, probe string, now float64) (backgroundSnapshot, error) {
	root, err := s.task(id)
	if err != nil {
		return backgroundSnapshot{}, err
	}
	defer root.Close()
	snap, err := readBackgroundSnapshot(id, func(name string) ([]byte, error) { return readSmall(root, name) })
	if err == nil {
		snap.setStatus(probe, now)
	}
	return snap, err
}

func readBackgroundSnapshot(id string, read func(string) ([]byte, error)) (backgroundSnapshot, error) {
	var snap backgroundSnapshot
	readJSON := func(name string, value any) bool {
		data, err := read(name)
		return err == nil && strings.HasPrefix(strings.TrimSpace(string(data)), "{") && json.Unmarshal(data, value) == nil
	}
	if !readJSON("meta.json", &snap.Meta) || snap.Meta.ID != id {
		return snap, os.ErrNotExist
	}
	var request struct {
		Reason string `json:"reason"`
	}
	if readJSON("stop_request.json", &request) {
		snap.Stop = request.Reason
		if snap.Stop != "log_budget" && snap.Stop != "session_teardown" {
			snap.Stop = "user_stop"
		}
	}
	if data, err := read("pgid"); err == nil {
		snap.PGID, _ = strconv.Atoi(strings.TrimSpace(string(data)))
		if snap.PGID < 1 {
			snap.PGID = 0
		}
	}
	for _, name := range []string{"result.json", "result.synthesized.json"} {
		var result backgroundResult
		if readJSON(name, &result) && (result.RunNonce == "" || result.RunNonce == snap.Meta.RunNonce) {
			result.Synthesized = name == "result.synthesized.json"
			snap.Result = &result
			break
		}
	}
	return snap, nil
}

func (snap *backgroundSnapshot) setStatus(probe string, now float64) {
	switch {
	case snap.Result != nil:
		result := snap.Result
		switch {
		case result.ExitCode != nil && *result.ExitCode == 0:
			snap.Status = "succeeded"
		case result.Synthesized && (result.Status == "succeeded" || result.Status == "failed" || result.Status == "cancelled" || result.Status == "lost"):
			snap.Status = result.Status
			if snap.Status == "failed" {
				snap.Failure = "start_failed"
			}
		case result.Synthesized || result.SignalForwarded && snap.Stop != "":
			if snap.Stop == "log_budget" {
				snap.Status = "failed"
				snap.Failure = "log_budget_exceeded"
			} else if snap.Stop != "" {
				snap.Status = "cancelled"
			} else {
				snap.Status = "lost"
			}
		default:
			snap.Status = "failed"
		}
	case snap.PGID == 0:
		if now-snap.Meta.CreatedAt < 20 {
			snap.Status = "starting"
		} else {
			snap.Status = "failed"
			snap.Failure = "start_failed"
		}
	case probe == "mismatch":
		if snap.Stop != "" {
			snap.Status = "cancelled"
		} else {
			snap.Status = "lost"
		}
	default:
		if snap.Stop != "" {
			snap.Status = "cancelling"
		} else {
			snap.Status = "running"
		}
	}
}
func (s BackgroundService) persist(id, reason, status string) error {
	root, err := s.task(id)
	if err != nil {
		return err
	}
	defer root.Close()
	var meta backgroundMeta
	if !backgroundJSON(root, "meta.json", &meta) {
		return os.ErrNotExist
	}
	for _, name := range []string{"result.json", "result.synthesized.json"} {
		var result backgroundResult
		if backgroundJSON(root, name, &result) {
			return nil
		}
	}
	return writeRootJSON(root, "result.synthesized.json", map[string]any{"run_nonce": meta.RunNonce, "exit_code": nil, "signal_forwarded": false, "ended_at": float64(time.Now().UnixNano()) / 1e9, "synthesized": true, "synthesized_reason": reason, "synthesized_status": status})
}
func (s BackgroundService) current(id string) (backgroundSnapshot, error) {
	snap, err := s.snapshot(id, "unknown", float64(time.Now().UnixNano())/1e9)
	if err == nil && snap.terminal() && snap.Result == nil {
		if err = s.persist(id, "derived_terminal", snap.Status); err == nil {
			snap, err = s.snapshot(id, "unknown", float64(time.Now().UnixNano())/1e9)
		}
	}
	return snap, err
}

// verify discovers wrappers that disappeared without publishing a result. A
// failed remote probe leaves the file-derived state unchanged.
func (s BackgroundService) verify(ctx context.Context, id string) (backgroundSnapshot, error) {
	snap, err := s.current(id)
	if err != nil || snap.terminal() || snap.PGID == 0 {
		return snap, err
	}
	probe := s.probe(ctx, snap, "")
	if err = ctx.Err(); err != nil {
		return snap, err
	}
	if probe != "mismatch" {
		return snap, nil
	}
	snap, err = s.snapshot(id, probe, float64(time.Now().UnixNano())/1e9)
	if err != nil {
		return snap, err
	}
	if snap.Result == nil {
		if err = s.persist(id, "derived_terminal", snap.Status); err != nil {
			return snap, err
		}
		return s.current(id)
	}
	return snap, nil
}
func (s BackgroundService) ids() ([]string, error) {
	root, err := os.OpenRoot(s.Root)
	if errors.Is(err, os.ErrNotExist) {
		return []string{}, nil
	}
	if err != nil {
		return nil, err
	}
	defer root.Close()
	dir, err := root.Open(".")
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	entries, err := dir.ReadDir(-1)
	if err != nil {
		return nil, err
	}
	ids := []string{}
	for _, entry := range entries {
		if entry.IsDir() && safeBackgroundID(entry.Name()) {
			ids = append(ids, entry.Name())
		}
	}
	sort.Strings(ids)
	return ids, nil
}

// log reads a bounded tail window, while counting newlines with constant memory.
func (s BackgroundService) log(id string, tail int, countLines bool) (string, int, error) {
	root, err := s.task(id)
	if err != nil {
		return "", 0, err
	}
	defer root.Close()
	file, err := root.Open("combined.log")
	if errors.Is(err, os.ErrNotExist) {
		return "", 0, nil
	}
	if err != nil {
		return "", 0, err
	}
	defer file.Close()
	count := 0
	reader := bufio.NewReaderSize(file, 1<<16)
	for countLines {
		data, e := reader.ReadSlice('\n')
		if len(data) > 0 && data[len(data)-1] == '\n' {
			count++
		}
		if e == io.EOF {
			break
		}
		if e != nil && e != bufio.ErrBufferFull {
			return "", 0, e
		}
	}
	if tail <= 0 {
		return "", count, nil
	}
	info, err := file.Stat()
	if err != nil {
		return "", 0, err
	}
	window := int64(tail) * 4096
	if window > 1<<20 || window < 0 {
		window = 1 << 20
	}
	offset := max(int64(0), info.Size()-window)
	if _, err = file.Seek(offset, io.SeekStart); err != nil {
		return "", 0, err
	}
	reader.Reset(file)
	if offset > 0 {
		_, _ = reader.ReadString('\n')
	}
	data, err := io.ReadAll(io.LimitReader(reader, window))
	if err != nil {
		return "", 0, err
	}
	decoded, err := unicode.UTF8.NewDecoder().Bytes(data)
	if err != nil {
		return "", 0, err
	}
	text := strings.ReplaceAll(string(decoded), "\r\n", "\n")
	lines := backgroundLines(text)
	if text == "" {
		lines = []string{}
	}
	if len(lines) > tail {
		lines = lines[len(lines)-tail:]
	}
	return strings.Join(lines, "\n"), count, nil
}
func backgroundLines(text string) []string {
	if text == "" {
		return []string{}
	}
	text = strings.ReplaceAll(text, "\r\n", "\n")
	for _, sep := range []string{"\r", "\v", "\f", "\x1c", "\x1d", "\x1e", "\u0085", "\u2028", "\u2029"} {
		text = strings.ReplaceAll(text, sep, "\n")
	}
	return strings.Split(strings.TrimSuffix(text, "\n"), "\n")
}
func (s BackgroundService) public(snap backgroundSnapshot, debug bool) (map[string]any, error) {
	output, count, err := s.log(snap.Meta.ID, 5, true)
	if err != nil {
		return nil, err
	}
	recent := []string{}
	if output != "" {
		recent = strings.Split(output, "\n")
	}
	now := float64(time.Now().UnixNano()) / 1e9
	var ended *float64
	var exit *int
	if snap.Result != nil {
		ended = snap.Result.EndedAt
		exit = snap.Result.ExitCode
	}
	if ended != nil && *ended != 0 {
		now = *ended
	}
	value := map[string]any{"id": snap.Meta.ID, "description": snap.Meta.Description, "command": snap.Meta.Command, "log_path": filepath.ToSlash(filepath.Join(s.ContainerRoot, snap.Meta.ID, "combined.log")), "status": snap.Status, "elapsed_seconds": math.Round(max(0, now-snap.Meta.CreatedAt)*10) / 10, "exit_code": exit, "started_at": snap.Meta.CreatedAt, "finished_at": ended, "recent_output": recent, "output_lines_count": count}
	if snap.Meta.CreatedAt == 0 {
		delete(value, "started_at")
		delete(value, "elapsed_seconds")
	}
	if snap.Failure != "" {
		value["failure_reason"] = snap.Failure
	}
	if debug {
		value["task_id"] = snap.Meta.ID
		if snap.Meta.Owner != nil {
			value["owner"] = *snap.Meta.Owner
		}
	}
	return value, nil
}
func (s BackgroundService) List(ctx context.Context, debug bool) ([]map[string]any, error) {
	ids, err := s.ids()
	if err != nil {
		return nil, err
	}
	result := []map[string]any{}
	for _, id := range ids {
		if err = ctx.Err(); err != nil {
			return nil, err
		}
		snap, e := s.verify(ctx, id)
		if errors.Is(e, os.ErrNotExist) {
			continue
		}
		if e != nil {
			return nil, e
		}
		value, e := s.public(snap, debug)
		if e != nil {
			return nil, e
		}
		result = append(result, value)
	}
	return result, nil
}
func (s BackgroundService) Detail(ctx context.Context, id string, tail int, debug bool) (map[string]any, error) {
	snap, err := s.verify(ctx, id)
	if err != nil {
		return nil, err
	}
	value, err := s.public(snap, debug)
	if err != nil {
		return nil, err
	}
	output, _, err := s.log(id, tail, false)
	if err != nil {
		return nil, err
	}
	lines := []string{}
	if output != "" {
		lines = strings.Split(output, "\n")
	}
	value["output"] = output
	value["lines"] = lines
	value["recent_output"] = lines
	value["tail"] = tail
	return value, ctx.Err()
}
func backgroundQuote(value string) string { return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'" }

// ErrBackgroundSandboxGone means the sandbox lifecycle lookup confirmed absence.
var ErrBackgroundSandboxGone = errors.New("background sandbox is gone")

func (s BackgroundService) probe(ctx context.Context, snap backgroundSnapshot, sig string) string {
	if snap.PGID == 0 {
		return "mismatch"
	}
	if s.Command == nil {
		return "unknown"
	}
	pattern := snap.Meta.ID
	if snap.Meta.RunNonce != "" {
		pattern += " " + snap.Meta.RunNonce
	}
	script := fmt.Sprintf(`python3 - %d %s %s <<'PY'
import os,sys,signal
pid=int(sys.argv[1]); pattern=sys.argv[2]; sig=sys.argv[3]
try:
 with open('/proc/%%d/cmdline'%%pid,'rb') as f: cmd=f.read().replace(b'\0',b' ').decode(errors='replace')
except FileNotFoundError: print('mismatch'); sys.exit()
except OSError: print('unknown'); sys.exit()
if pattern not in cmd: print('mismatch'); sys.exit()
if sig:
 try: os.killpg(pid,getattr(signal,'SIG'+sig))
 except ProcessLookupError: print('mismatch'); sys.exit()
 except OSError: print('unknown'); sys.exit()
print('match')
PY`, snap.PGID, backgroundQuote(pattern), backgroundQuote(sig))
	output, err := s.Command(ctx, script)
	if errors.Is(err, ErrBackgroundSandboxGone) {
		return "mismatch"
	}
	if err != nil {
		return "unknown"
	}
	probe := strings.TrimSpace(output)
	if probe != "match" && probe != "mismatch" {
		return "unknown"
	}
	return probe
}
func backgroundWait(ctx context.Context) error {
	timer := time.NewTimer(200 * time.Millisecond)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
func (s BackgroundService) Stop(ctx context.Context, id, reason string, debug bool) (map[string]any, error) {
	return s.stop(ctx, id, reason, debug, 20*time.Second, 3*time.Second, 20*time.Second)
}
func (s BackgroundService) stop(ctx context.Context, id, reason string, debug bool, starting, term, confirm time.Duration) (map[string]any, error) {
	if reason != "user_stop" && reason != "session_teardown" && reason != "log_budget" {
		return nil, errors.New("invalid background stop reason")
	}
	snap, err := s.current(id)
	if err != nil {
		return nil, err
	}
	result := func(ok bool, why, message string) (map[string]any, error) {
		current, e := s.current(id)
		if e != nil {
			return nil, e
		}
		task, e := s.public(current, debug)
		return map[string]any{"ok": ok, "reason": why, "message": message, "task": task}, e
	}
	if snap.terminal() {
		return result(true, "", "任务 "+id+" 已经是 "+snap.Status)
	}
	root, err := s.task(id)
	if err != nil {
		return nil, err
	}
	var existing struct {
		Reason string `json:"reason"`
	}
	if !backgroundJSON(root, "stop_request.json", &existing) {
		err = writeRootJSON(root, "stop_request.json", map[string]any{"reason": reason, "requested_at": float64(time.Now().UnixNano()) / 1e9})
	}
	root.Close()
	if err != nil {
		return nil, err
	}
	if err = ctx.Err(); err != nil {
		return nil, err
	}
	if snap.Status == "starting" {
		deadline := time.Now().Add(starting)
		for snap.PGID == 0 && snap.Result == nil {
			if time.Now().After(deadline) {
				return result(false, "starting", "任务仍在启动中，停止请求已记录，可稍后重试。")
			}
			if err = backgroundWait(ctx); err != nil {
				return nil, err
			}
			snap, err = s.current(id)
			if err != nil {
				return nil, err
			}
		}
		if snap.terminal() {
			return result(true, "", "任务 "+id+" 已停止")
		}
	}
	probe := s.probe(ctx, snap, "")
	if probe == "unknown" {
		return result(false, "probe_unknown", "无法确认任务的进程状态（沙盒暂时不可达），未发送信号")
	}
	if probe == "mismatch" {
		if err = s.persist(id, "wrapper_absent", ""); err != nil {
			return nil, err
		}
		return result(true, "", "任务 "+id+" 已停止")
	}
	for _, step := range []struct {
		signal string
		wait   time.Duration
	}{{"TERM", term}, {"KILL", confirm}} {
		s.probe(ctx, snap, step.signal)
		deadline := time.Now().Add(step.wait)
		for {
			if err = ctx.Err(); err != nil {
				return nil, err
			}
			current, e := s.current(id)
			if e != nil {
				return nil, e
			}
			if current.Result != nil {
				return result(true, "", "任务 "+id+" 已停止")
			}
			if s.probe(ctx, snap, "") == "mismatch" {
				if err = s.persist(id, "killed_before_result", ""); err != nil {
					return nil, err
				}
				return result(true, "", "任务 "+id+" 已停止")
			}
			if time.Now().After(deadline) {
				break
			}
			if err = backgroundWait(ctx); err != nil {
				return nil, err
			}
		}
	}
	return result(false, "still_running", "停止超时，任务保持 cancelling 状态，可稍后重试。")
}
func (s BackgroundService) StopAll(ctx context.Context, reason, owner string, debug bool) ([]map[string]any, error) {
	ids, err := s.ids()
	if err != nil {
		return nil, err
	}
	results := []map[string]any{}
	for _, id := range ids {
		snap, e := s.current(id)
		if errors.Is(e, os.ErrNotExist) {
			continue
		}
		if e != nil {
			return nil, e
		}
		if snap.terminal() || owner != "" && (snap.Meta.Owner == nil || *snap.Meta.Owner != owner) {
			continue
		}
		value, e := s.Stop(ctx, id, reason, debug)
		if e != nil {
			return nil, e
		}
		results = append(results, value)
	}
	return results, nil
}
