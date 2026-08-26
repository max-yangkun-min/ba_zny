package daemon

import (
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sort"
	"strings"
	"sync"
	"time"
)

const terminalBufferLimit = 1024 * 1024

type terminalStartParams struct {
	SessionID string `json:"session_id,omitempty"`
	RuntimeID string `json:"runtime_id"`
	Cwd       string `json:"cwd,omitempty"`
	Rows      uint16 `json:"rows,omitempty"`
	Cols      uint16 `json:"cols,omitempty"`
}

type terminalSessionParams struct {
	SessionID string `json:"session_id"`
	Data      string `json:"data,omitempty"`
	Offset    int64  `json:"offset,omitempty"`
	Rows      uint16 `json:"rows,omitempty"`
	Cols      uint16 `json:"cols,omitempty"`
}

type terminalSession struct {
	id        string
	runtimeID string
	command   string
	process   terminalProcess
	startedAt time.Time

	mu       sync.Mutex
	buffer   []byte
	base     int64
	next     int64
	exitCode *int
	done     bool
	onOutput func([]byte, int64)
	onExit   func(int)
}

func (s *Server) startTerminalSession(params terminalStartParams) (map[string]any, error) {
	runtimeID := strings.TrimSpace(params.RuntimeID)
	if runtimeID == "" {
		return nil, errors.New("runtime_id is required")
	}
	command, args, err := terminalCommandForRuntime(runtimeID)
	if err != nil {
		return nil, err
	}
	path, err := exec.LookPath(command)
	if err != nil {
		return nil, fmt.Errorf("%s executable not found: %w", command, err)
	}
	sessionID := strings.TrimSpace(params.SessionID)
	if sessionID == "" {
		sessionID = fmt.Sprintf("term_%d", time.Now().UnixNano())
	}
	cwd := strings.TrimSpace(params.Cwd)
	if cwd == "" {
		cwd = s.workspace
	} else {
		cwd = s.resolveAgentPath(cwd)
	}
	rows := params.Rows
	if rows == 0 {
		rows = 30
	}
	cols := params.Cols
	if cols == 0 {
		cols = 100
	}

	env := os.Environ()
	processArgs := args
	var bashRCPath string
	if strings.EqualFold(runtimeID, "bash") || strings.EqualFold(runtimeID, "rt_bash") {
		// Keep the built-in Bash window visually useful even when the host has no
		// .bashrc/theme configured. This is intentionally dependency-free.
		bashRC, rcErr := createBladeBashRC()
		if rcErr != nil {
			return nil, fmt.Errorf("create bash theme: %w", rcErr)
		}
		bashRCPath = bashRC
		processArgs = []string{"--noprofile", "--rcfile", bashRCPath, "-i"}
		env = append(env,
			"TERM=xterm-256color",
			"COLORTERM=truecolor",
			"CLICOLOR=1",
			"LSCOLORS=GxFxCxDxBxegedabagaced",
			"LS_COLORS=di=38;5;75:ln=38;5;141:so=38;5;213:pi=38;5;221:ex=38;5;114:bd=38;5;221:cd=38;5;221:su=38;5;196:sg=38;5;196:tw=38;5;48:ow=38;5;48",
			`PS1=\[\e[38;5;75m\]\W\[\e[38;5;141m\]$(git branch --show-current 2>/dev/null | sed 's/^/ (/;s/$/)/')\[\e[38;5;245m\] ❯ \[\e[0m\]`,
		)
	}
	process, err := startTerminalProcess(terminalProcessStartParams{
		path: path,
		args: processArgs,
		cwd:  cwd,
		env:  env,
		rows: rows,
		cols: cols,
	})
	if err != nil {
		if bashRCPath != "" {
			_ = os.Remove(bashRCPath)
		}
		return nil, fmt.Errorf("start terminal: %w", err)
	}
	session := &terminalSession{
		id:        sessionID,
		runtimeID: runtimeID,
		command:   command,
		process:   process,
		startedAt: time.Now(),
		onOutput: func(data []byte, offset int64) {
			if s.eventSink != nil {
				s.eventSink(map[string]any{
					"type":        "terminal_output",
					"session_id":  sessionID,
					"offset":      offset,
					"data_base64": base64.StdEncoding.EncodeToString(data),
				})
			}
		},
		onExit: func(exitCode int) {
			if s.eventSink != nil {
				s.eventSink(map[string]any{
					"type":       "terminal_exit",
					"session_id": sessionID,
					"code":       exitCode,
				})
			}
		},
	}
	s.terminalMu.Lock()
	if s.terminalSessions == nil {
		s.terminalSessions = make(map[string]*terminalSession)
	}
	if old := s.terminalSessions[sessionID]; old != nil {
		old.stop()
	}
	s.terminalSessions[sessionID] = session
	s.terminalMu.Unlock()

	go session.readLoop()
	go func() {
		exitCode := process.wait()
		session.markDone(exitCode)
		if bashRCPath != "" {
			_ = os.Remove(bashRCPath)
		}
	}()

	return map[string]any{
		"session_id": sessionID,
		"runtime_id": runtimeID,
		"command":    command,
	}, nil
}

func createBladeBashRC() (string, error) {
	file, err := os.CreateTemp("", "blade-bash-*.rc")
	if err != nil {
		return "", err
	}
	defer file.Close()
	content := `# Blade terminal theme
if [ -f "$HOME/.bashrc" ]; then source "$HOME/.bashrc"; fi
if command ls --color=auto -d . >/dev/null 2>&1; then
  alias ls='command ls --color=auto'
else
  alias ls='command ls -G'
fi
alias ll='ls -lah'
PS1='\[\e[38;5;75m\]\W\[\e[38;5;141m\]$(git branch --show-current 2>/dev/null | sed "s/^/ (/;s/$/)/")\[\e[38;5;245m\] ❯ \[\e[0m\]'
`
	if _, err := file.WriteString(content); err != nil {
		_ = os.Remove(file.Name())
		return "", err
	}
	return file.Name(), nil
}

func terminalCommandForRuntime(runtimeID string) (string, []string, error) {
	provider := strings.TrimSpace(runtimeID)
	provider = strings.TrimPrefix(provider, "rt_")
	switch provider {
	case "bash":
		return "bash", []string{"-i"}, nil
	case "powershell":
		return "powershell.exe", []string{"-NoLogo"}, nil
	case "codex":
		return "codex", nil, nil
	case "claude":
		return "claude", nil, nil
	case "pi":
		return "pi", nil, nil
	case "opencode":
		return "opencode", nil, nil
	default:
		return "", nil, fmt.Errorf("terminal runtime %q is not implemented", runtimeID)
	}
}

func (s *Server) getTerminalSession(id string) (*terminalSession, error) {
	sessionID := strings.TrimSpace(id)
	if sessionID == "" {
		return nil, errors.New("session_id is required")
	}
	s.terminalMu.Lock()
	defer s.terminalMu.Unlock()
	session := s.terminalSessions[sessionID]
	if session == nil {
		return nil, fmt.Errorf("terminal session %q not found", sessionID)
	}
	return session, nil
}

func (s *Server) listTerminalSessions() map[string]any {
	s.terminalMu.Lock()
	type sessionEntry struct {
		session *terminalSession
		started time.Time
	}
	entries := make([]sessionEntry, 0, len(s.terminalSessions))
	for _, session := range s.terminalSessions {
		entries = append(entries, sessionEntry{session: session, started: session.startedAt})
	}
	s.terminalMu.Unlock()
	sort.SliceStable(entries, func(i, j int) bool {
		if entries[i].started.Equal(entries[j].started) {
			return entries[i].session.id < entries[j].session.id
		}
		return entries[i].started.Before(entries[j].started)
	})
	sessions := make([]map[string]any, 0, len(entries))
	for _, entry := range entries {
		sessions = append(sessions, entry.session.summary())
	}
	return map[string]any{"sessions": sessions}
}

func (s *Server) inputTerminalSession(params terminalSessionParams) (map[string]bool, error) {
	session, err := s.getTerminalSession(params.SessionID)
	if err != nil {
		return nil, err
	}
	if err := session.write(params.Data); err != nil {
		return nil, err
	}
	return map[string]bool{"sent": true}, nil
}

func (s *Server) pollTerminalSession(params terminalSessionParams) (map[string]any, error) {
	session, err := s.getTerminalSession(params.SessionID)
	if err != nil {
		return nil, err
	}
	return session.poll(params.Offset), nil
}

func (s *Server) resizeTerminalSession(params terminalSessionParams) (map[string]bool, error) {
	session, err := s.getTerminalSession(params.SessionID)
	if err != nil {
		return nil, err
	}
	rows := params.Rows
	if rows == 0 {
		rows = 30
	}
	cols := params.Cols
	if cols == 0 {
		cols = 100
	}
	if err := session.resize(rows, cols); err != nil {
		return nil, err
	}
	return map[string]bool{"resized": true}, nil
}

func (s *Server) stopTerminalSession(params terminalSessionParams) (map[string]bool, error) {
	session, err := s.getTerminalSession(params.SessionID)
	if err != nil {
		return nil, err
	}
	session.stop()
	s.terminalMu.Lock()
	delete(s.terminalSessions, params.SessionID)
	s.terminalMu.Unlock()
	return map[string]bool{"stopped": true}, nil
}

func (t *terminalSession) summary() map[string]any {
	t.mu.Lock()
	defer t.mu.Unlock()
	result := map[string]any{
		"session_id": t.id,
		"runtime_id": t.runtimeID,
		"command":    t.command,
		"started_at": t.startedAt.UnixMilli(),
		"done":       t.done,
	}
	if t.exitCode != nil {
		result["exit_code"] = *t.exitCode
	}
	return result
}

func (t *terminalSession) readLoop() {
	buf := make([]byte, 8192)
	for {
		t.mu.Lock()
		process := t.process
		t.mu.Unlock()
		if process == nil {
			return
		}
		n, err := process.Read(buf)
		if n > 0 {
			t.append(buf[:n])
		}
		if err != nil {
			if !errors.Is(err, io.EOF) {
				t.append([]byte("\r\n[terminal closed]\r\n"))
			}
			return
		}
	}
}

func (t *terminalSession) append(data []byte) {
	t.mu.Lock()
	t.buffer = append(t.buffer, data...)
	t.next += int64(len(data))
	if len(t.buffer) > terminalBufferLimit {
		drop := len(t.buffer) - terminalBufferLimit
		t.buffer = append([]byte(nil), t.buffer[drop:]...)
		t.base += int64(drop)
	}
	offset := t.next
	onOutput := t.onOutput
	t.mu.Unlock()
	if onOutput != nil && len(data) > 0 {
		onOutput(data, offset)
	}
}

func (t *terminalSession) write(data string) error {
	t.mu.Lock()
	process := t.process
	done := t.done
	t.mu.Unlock()
	if done {
		return errors.New("terminal session has exited")
	}
	if process == nil {
		return errors.New("terminal session is not running")
	}
	_, err := io.WriteString(process, data)
	return err
}

func (t *terminalSession) poll(offset int64) map[string]any {
	t.mu.Lock()
	defer t.mu.Unlock()
	start := offset
	if start < t.base {
		start = t.base
	}
	if start > t.next {
		start = t.next
	}
	relative := int(start - t.base)
	output := ""
	if relative >= 0 && relative < len(t.buffer) {
		output = string(t.buffer[relative:])
	}
	result := map[string]any{
		"output":     output,
		"offset":     t.next,
		"base":       t.base,
		"done":       t.done,
		"runtime_id": t.runtimeID,
		"command":    t.command,
	}
	if t.exitCode != nil {
		result["exit_code"] = *t.exitCode
	}
	return result
}

func (t *terminalSession) resize(rows, cols uint16) error {
	t.mu.Lock()
	process := t.process
	t.mu.Unlock()
	if process == nil {
		return errors.New("terminal session is not running")
	}
	return process.resize(rows, cols)
}

func (t *terminalSession) stop() {
	t.mu.Lock()
	process := t.process
	t.mu.Unlock()
	if process != nil {
		process.stop()
	}
}

func (t *terminalSession) markDone(exitCode int) {
	t.mu.Lock()
	if t.done {
		t.mu.Unlock()
		return
	}
	t.exitCode = &exitCode
	t.done = true
	onExit := t.onExit
	t.mu.Unlock()
	if onExit != nil {
		onExit(exitCode)
	}
}
