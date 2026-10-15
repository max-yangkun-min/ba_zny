package daemon

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

type captureWindow struct {
	ID      int    `json:"id"`
	App     string `json:"app"`
	Title   string `json:"title"`
	X       int    `json:"x"`
	Y       int    `json:"y"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
	Visible bool   `json:"visible"`
}

type captureTask struct {
	StreamID  string        `json:"stream_id"`
	SessionID string        `json:"session_id,omitempty"`
	Window    captureWindow `json:"window"`
	FPS       int           `json:"fps"`
	StartedAt string        `json:"started_at"`
	cancel    context.CancelFunc
}

// blade 根持久化 flag（见 cmd/root.go），可出现在子命令前后，daemon 侧解析前需剥离。
var captureRootBoolFlags = map[string]bool{"--json": true}
var captureRootValueFlags = map[string]bool{"--jq": true, "--api-url": true, "--api-token": true}

// stripRootFlags 剥离 blade 根持久化 flag，让 daemon 侧只看到子命令与其参数。
// 智能体常用 blade --json capture ... 或 blade capture start --json ... 等写法，
// 不剥离会导致命令识别失败或被当成未知 capture 参数拒绝。
func stripRootFlags(fields []string) []string {
	out := make([]string, 0, len(fields))
	for i := 0; i < len(fields); i++ {
		f := fields[i]
		if name, _, ok := strings.Cut(f, "="); ok && (captureRootBoolFlags[name] || captureRootValueFlags[name]) {
			continue // --flag=value 形式
		}
		if captureRootBoolFlags[f] {
			continue
		}
		if captureRootValueFlags[f] {
			i++ // 跳过随后的值 token
			continue
		}
		out = append(out, f)
	}
	return out
}

func (s *Server) isCaptureCommand(command string) bool {
	fields, err := splitCommandLine(command)
	if err != nil {
		return false
	}
	fields = stripRootFlags(fields)
	for _, field := range fields {
		// These invoke the CLI client, which forwards to the selected computer.
		if field == "--computer" || strings.HasPrefix(field, "--computer=") || field == "--help" || field == "-h" {
			return false
		}
	}
	if len(fields) < 2 {
		return false
	}
	return isBladeExecutable(fields[0]) && fields[1] == "capture"
}

func (s *Server) executeCaptureCommand(command string, params executeCommandParams) (map[string]any, error) {
	fields, splitErr := splitCommandLine(command)
	if splitErr != nil {
		return captureCommandResult(nil, splitErr.Error(), 2), nil
	}
	fields = stripRootFlags(fields)
	if len(fields) < 3 {
		return captureCommandResult(nil, "用法：blade capture list|start|stop|status", 2), nil
	}
	action := fields[2]
	args := fields[3:]
	if strings.HasPrefix(action, "--") {
		action = "start"
		args = fields[2:]
	}
	var (
		data any
		err  error
	)
	switch action {
	case "list":
		data, err = listCaptureWindows()
	case "screenshot":
		data, err = captureScreenshot(args)
	case "start":
		data, err = s.captureStart(args, params.Env)
	case "stop":
		data, err = s.captureStop(args, params.Env["BLADE_SESSION_ID"])
	case "status":
		data, err = s.captureStatus(params.Env["BLADE_SESSION_ID"])
	default:
		return captureCommandResult(nil, "未知 capture 动作："+action, 2), nil
	}
	if err != nil {
		return captureCommandResult(nil, err.Error(), 1), nil
	}
	return captureCommandResult(data, "", 0), nil
}

func splitCommandLine(command string) ([]string, error) {
	var fields []string
	var b strings.Builder
	var quote rune
	escaped := false
	inField := false
	for _, r := range command {
		if escaped {
			b.WriteRune(r)
			escaped = false
			inField = true
			continue
		}
		if quote != 0 {
			if r == '\\' && quote != '\'' {
				escaped = true
				inField = true
				continue
			}
			if r == quote {
				quote = 0
			} else {
				b.WriteRune(r)
			}
			inField = true
			continue
		}
		if r == '\'' || r == '"' {
			quote = r
			inField = true
			continue
		}
		if r == ' ' || r == '\t' || r == '\n' {
			if inField {
				fields = append(fields, b.String())
				b.Reset()
				inField = false
			}
			continue
		}
		b.WriteRune(r)
		inField = true
	}
	if escaped {
		return nil, errors.New("命令行末尾不能是反斜杠")
	}
	if quote != 0 {
		return nil, errors.New("命令行引号未闭合")
	}
	if inField {
		fields = append(fields, b.String())
	}
	return fields, nil
}

func isBladeExecutable(command string) bool {
	base := strings.ToLower(filepath.Base(command))
	return base == "blade" || base == "blade.exe"
}

func captureCommandResult(data any, errText string, exitCode int) map[string]any {
	output := ""
	if errText != "" {
		output = errText + "\n"
	} else {
		raw, err := json.MarshalIndent(data, "", "  ")
		if err != nil {
			output = fmt.Sprintf("%v\n", data)
		} else {
			output = string(raw) + "\n"
		}
	}
	return map[string]any{"output": output, "exit_code": exitCode, "timed_out": false}
}

func (s *Server) captureStart(args []string, env map[string]string) (map[string]any, error) {
	id, name, fps, replace, err := parseCaptureStartArgs(args)
	if err != nil {
		return nil, err
	}
	if fps <= 0 {
		fps = 3
	}
	if fps > 30 {
		return nil, errors.New("--fps 不能超过 30")
	}
	window, err := resolveCaptureWindow(id, name)
	if err != nil {
		return nil, err
	}
	sessionID := strings.TrimSpace(env["BLADE_SESSION_ID"])
	if sessionID == "" {
		return nil, errors.New("窗口推送需要会话 ID，请从沙盒使用 blade capture --computer <电脑> start")
	}
	streamID := "cap_" + strconv.FormatInt(time.Now().UnixNano(), 36)
	ctx, cancel := context.WithCancel(context.Background())
	task := &captureTask{
		StreamID:  streamID,
		SessionID: sessionID,
		Window:    window,
		FPS:       fps,
		StartedAt: time.Now().Format(time.RFC3339),
		cancel:    cancel,
	}

	s.captureMu.Lock()
	if s.captureTasks == nil {
		s.captureTasks = map[string]*captureTask{}
	}
	if replace {
		for existingID, existing := range s.captureTasks {
			if existing.Window.ID == window.ID && existing.SessionID == sessionID {
				existing.cancel()
				delete(s.captureTasks, existingID)
			}
		}
	}
	if len(s.captureTasks) >= 2 {
		s.captureMu.Unlock()
		cancel()
		return nil, errors.New("最多同时录制 2 个窗口，请先 blade capture stop <stream_id>")
	}
	s.captureTasks[streamID] = task
	s.captureMu.Unlock()

	go s.runCaptureTask(ctx, task)
	return map[string]any{
		"stream_id":  streamID,
		"session_id": sessionID,
		"window":     window,
		"fps":        fps,
		"event":      "daemon:capture_frame",
	}, nil
}

func captureScreenshot(args []string) (map[string]any, error) {
	id, name, _, _, err := parseCaptureStartArgs(args)
	if err != nil {
		return nil, err
	}
	window, err := resolveCaptureWindow(id, name)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	frame, err := captureWindowPNG(ctx, window.ID)
	if err != nil {
		return nil, err
	}
	// Stay below the 16 MiB WebSocket message limit after base64/JSON expansion.
	if len(frame) > 10*1024*1024 {
		return nil, errors.New("窗口截图超过 10 MiB，请缩小窗口后重试")
	}
	return map[string]any{"data_base64": base64.StdEncoding.EncodeToString(frame), "mime": "image/png", "window": window}, nil
}

func parseCaptureStartArgs(args []string) (int, string, int, bool, error) {
	var id int
	var name string
	fps := 3
	replace := false
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--id":
			i++
			if i >= len(args) {
				return 0, "", 0, false, errors.New("--id 需要窗口 ID")
			}
			parsed, err := strconv.Atoi(args[i])
			if err != nil {
				return 0, "", 0, false, errors.New("--id 必须是数字")
			}
			id = parsed
		case "--name":
			i++
			if i >= len(args) {
				return 0, "", 0, false, errors.New("--name 需要窗口名称")
			}
			name = args[i]
		case "--fps":
			i++
			if i >= len(args) {
				return 0, "", 0, false, errors.New("--fps 需要数值")
			}
			parsed, err := strconv.Atoi(args[i])
			if err != nil {
				return 0, "", 0, false, errors.New("--fps 必须是数字")
			}
			fps = parsed
		case "--replace":
			replace = true
		default:
			return 0, "", 0, false, fmt.Errorf("未知参数：%s", args[i])
		}
	}
	if id <= 0 && strings.TrimSpace(name) == "" {
		return 0, "", 0, false, errors.New("必须指定 --id 或 --name")
	}
	return id, name, fps, replace, nil
}

func (s *Server) captureStop(args []string, sessionID string) (map[string]any, error) {
	if len(args) != 1 {
		return nil, errors.New("用法：blade capture stop <stream_id>")
	}
	streamID := strings.TrimSpace(args[0])
	s.captureMu.Lock()
	task := s.captureTasks[streamID]
	if task != nil && task.SessionID == sessionID {
		delete(s.captureTasks, streamID)
	}
	s.captureMu.Unlock()
	if task == nil || task.SessionID != sessionID {
		return nil, fmt.Errorf("未找到录制流：%s", streamID)
	}
	task.cancel()
	s.sendCaptureEvent(map[string]any{
		"type":       "daemon:capture_stopped",
		"stream_id":  streamID,
		"session_id": task.SessionID,
		"reason":     "stopped_by_request",
	})
	return map[string]any{"stopped": true, "stream_id": streamID}, nil
}

func (s *Server) captureStatus(sessionID string) ([]map[string]any, error) {
	s.captureMu.Lock()
	defer s.captureMu.Unlock()
	rows := make([]map[string]any, 0, len(s.captureTasks))
	for _, task := range s.captureTasks {
		if task.SessionID != sessionID {
			continue
		}
		rows = append(rows, map[string]any{
			"stream_id":  task.StreamID,
			"session_id": task.SessionID,
			"window":     task.Window,
			"fps":        task.FPS,
			"started_at": task.StartedAt,
		})
	}
	return rows, nil
}

func resolveCaptureWindow(id int, name string) (captureWindow, error) {
	windows, err := listCaptureWindows()
	if err != nil {
		return captureWindow{}, err
	}
	if id > 0 {
		for _, window := range windows {
			if window.ID == id {
				return window, nil
			}
		}
		return captureWindow{}, fmt.Errorf("未找到窗口 ID %d", id)
	}
	query := strings.ToLower(strings.TrimSpace(name))
	var matches []captureWindow
	for _, window := range windows {
		if strings.Contains(strings.ToLower(window.App+" "+window.Title), query) {
			matches = append(matches, window)
		}
	}
	if len(matches) == 0 {
		return captureWindow{}, fmt.Errorf("未找到匹配窗口：%s", name)
	}
	if len(matches) > 1 {
		var b strings.Builder
		b.WriteString("匹配到多个窗口，请改用 --id：\n")
		for _, window := range matches {
			fmt.Fprintf(&b, "id=%d app=%s title=%s\n", window.ID, window.App, window.Title)
		}
		return captureWindow{}, errors.New(strings.TrimSpace(b.String()))
	}
	return matches[0], nil
}

func (s *Server) runCaptureTask(ctx context.Context, task *captureTask) {
	defer func() {
		s.captureMu.Lock()
		if s.captureTasks[task.StreamID] == task {
			delete(s.captureTasks, task.StreamID)
		}
		s.captureMu.Unlock()
		s.sendCaptureEvent(map[string]any{
			"type":       "daemon:capture_stopped",
			"stream_id":  task.StreamID,
			"session_id": task.SessionID,
			"reason":     "ended",
		})
	}()
	interval := time.Second / time.Duration(task.FPS)
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	seq := 0
	deadline := time.NewTimer(10 * time.Minute)
	defer deadline.Stop()
	for {
		frame, err := captureWindowPNG(ctx, task.Window.ID)
		if err == nil {
			seq++
			s.sendCaptureEvent(map[string]any{
				"type":        "daemon:capture_frame",
				"stream_id":   task.StreamID,
				"session_id":  task.SessionID,
				"seq":         seq,
				"timestamp":   time.Now().UnixMilli(),
				"mime":        "image/png",
				"width":       task.Window.Width,
				"height":      task.Window.Height,
				"data_base64": base64.StdEncoding.EncodeToString(frame),
			})
		}
		select {
		case <-ctx.Done():
			return
		case <-deadline.C:
			return
		case <-ticker.C:
		}
	}
}

func (s *Server) sendCaptureEvent(event map[string]any) {
	if s.eventSink != nil {
		s.eventSink(event)
	}
}
