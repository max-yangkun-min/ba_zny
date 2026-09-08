package daemon

// Lightweight adapters for CLI providers that expose a JSONL stream. The
// daemon deliberately normalizes only the events the server already knows how
// to persist and render; provider-specific wire details stay in this file.

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

type cliNativeProvider struct {
	id, display, protocol, executable string
	mode                              string
}

func (p cliNativeProvider) ID() string          { return p.id }
func (p cliNativeProvider) DisplayName() string { return p.display }
func (p cliNativeProvider) Protocol() string    { return p.protocol }
func (p cliNativeProvider) Start(sessionID, runtimeID, cwd, userHome string, sink func(any), start nativeProcessStarter) (nativeSession, error) {
	s := &cliNativeSession{provider: p, sessionID: sessionID, runtimeID: runtimeID, cwd: cwd, userHome: userHome, sink: sink, startProcess: start}
	if p.mode != "opencode" {
		if err := s.start(); err != nil {
			return nil, err
		}
	}
	return s, nil
}

type cliNativeSession struct {
	writeMu                             sync.Mutex
	startProcess                        nativeProcessStarter
	process                             *runningExecution
	closed                              bool
	provider                            cliNativeProvider
	sessionID, runtimeID, cwd, userHome string
	sink                                func(any)
	cmd                                 *exec.Cmd
	stdin                               io.WriteCloser
	threadID                            string
	turnActive                          bool
	mu                                  sync.Mutex
}

func (s *cliNativeSession) ProviderID() string { return s.provider.id }
func (s *cliNativeSession) RuntimeID() string  { return s.runtimeID }
func (s *cliNativeSession) ThreadID() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.threadID
}
func (s *cliNativeSession) ThreadIDAuthoritative() bool { return false }

func (s *cliNativeSession) Initialize(threadID, cwd string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return fmt.Errorf("native session is closed")
	}
	if cwd != "" {
		s.cwd = cwd
	}
	if threadID != "" {
		s.threadID = threadID
	} else if s.threadID == "" {
		// Claude and Pi expose their durable conversation identifier only after
		// the first frame. A stable provisional id lets the existing BA session
		// mapping work before that frame arrives.
		s.threadID = s.sessionID
	}
	return nil
}

func (s *cliNativeSession) Chat(message, approvalPolicy string, writableRoots []string) error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return fmt.Errorf("native session is closed")
	}
	s.turnActive = true
	s.mu.Unlock()
	if s.provider.mode == "opencode" {
		return s.chatOpenCode(message)
	}
	payload := map[string]any{}
	switch s.provider.mode {
	case "claude":
		payload = map[string]any{"type": "user", "message": map[string]any{"role": "user", "content": []map[string]string{{"type": "text", "text": message}}}}
	case "pi":
		payload = map[string]any{"type": "prompt", "message": message}
	default:
		return fmt.Errorf("unsupported CLI provider mode %q", s.provider.mode)
	}
	return s.writeJSON(payload)
}

func (s *cliNativeSession) Respond(requestID int, result any, rpcError any) error {
	// These providers are launched in autonomous mode. Keep the method for the
	// common contract; future interactive provider requests can use it without
	// changing the daemon dispatch surface.
	return s.writeJSON(map[string]any{"type": "response", "request_id": requestID, "result": result, "error": rpcError})
}

func (s *cliNativeSession) Cancel() error {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	return s.CancelAndWait(ctx)
}

func (s *cliNativeSession) CancelAndWait(ctx context.Context) error {
	s.mu.Lock()
	s.closed = true
	process, stdin := s.process, s.stdin
	s.mu.Unlock()
	if stdin != nil {
		_ = stdin.Close()
	}
	return stopNativeProcess(ctx, process)
}

func (s *cliNativeSession) start() error {
	path, err := exec.LookPath(s.provider.executable)
	if err != nil {
		return fmt.Errorf("%s executable not found: %w", s.provider.id, err)
	}
	var args []string
	switch s.provider.mode {
	case "claude":
		args = []string{"-p", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions", "--disallowedTools", "AskUserQuestion"}
	case "pi":
		args = []string{"--mode", "rpc"}
	}
	cmd := exec.Command(path, args...)
	cmd.Dir = s.cwd
	cmd.Stderr = os.Stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return fmt.Errorf("native session is closed")
	}
	process, err := s.startProcess(cmd)
	if err != nil {
		s.mu.Unlock()
		return fmt.Errorf("start %s: %w", s.provider.id, err)
	}
	s.cmd, s.stdin, s.process = cmd, stdin, process
	s.mu.Unlock()
	go func() { s.readLoop(stdout); finishNativeProcess(process) }()
	return nil
}

func (s *cliNativeSession) writeJSON(value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	data = append(data, '\n')
	s.mu.Lock()
	if s.closed || s.stdin == nil {
		s.mu.Unlock()
		return fmt.Errorf("%s session is not running", s.provider.id)
	}
	stdin := s.stdin
	s.mu.Unlock()
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err = stdin.Write(data)
	return err
}

func (s *cliNativeSession) chatOpenCode(message string) error {
	path, err := exec.LookPath("opencode")
	if err != nil {
		return fmt.Errorf("opencode executable not found: %w", err)
	}
	// OpenCode's non-interactive JSON runner hides reasoning unless the
	// explicit thinking flag is enabled. Keep the provider in unrestricted
	// mode as before, but expose completed reasoning parts to Blade events.
	args := []string{"run", "--format", "json", "--thinking", "--dangerously-skip-permissions", "--dir", s.cwd}
	if threadID := s.ThreadID(); threadID != "" && threadID != s.sessionID {
		args = append(args, "--session", threadID)
	}
	cmd := exec.Command(path, args...)
	cmd.Dir = s.cwd
	cmd.Stderr = os.Stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return fmt.Errorf("native session is closed")
	}
	if s.process != nil {
		select {
		case <-s.process.done:
		default:
			s.mu.Unlock()
			return fmt.Errorf("native session is still running")
		}
	}
	process, err := s.startProcess(cmd)
	if err != nil {
		s.mu.Unlock()
		return fmt.Errorf("start opencode: %w", err)
	}
	s.cmd, s.stdin, s.process = cmd, stdin, process
	s.mu.Unlock()
	go func() {
		_, _ = io.WriteString(stdin, message+"\n")
		_ = stdin.Close()
		s.readLoop(stdout)
		finishNativeProcess(process)
	}()
	return nil
}

func (s *cliNativeSession) readLoop(reader io.Reader) {
	scanner := bufio.NewScanner(reader)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var value map[string]any
		if json.Unmarshal([]byte(line), &value) != nil {
			continue
		}
		s.consume(value)
	}
	// Same reason as the Codex read loop: after the provider exits the server
	// is waiting on this turn's terminal event, not on an RPC. Without one the
	// session stays "running" until the native turn timeout. Only a turn that
	// never reached its own terminal event needs this; a provider shut down
	// between turns must not mark the last answer failed.
	s.mu.Lock()
	pending := s.turnActive
	s.turnActive = false
	s.mu.Unlock()
	if !pending {
		return
	}
	s.emit("system:error", map[string]any{"message": s.provider.display + " 已退出"})
	s.emit("llm:response:done", map[string]any{"status": "failed"})
}

func (s *cliNativeSession) emit(eventType string, payload map[string]any) {
	if s.sink == nil {
		return
	}
	if payload == nil {
		payload = map[string]any{}
	}
	payload["loop_name"] = "root"
	if eventType == "llm:response:done" {
		s.mu.Lock()
		s.turnActive = false
		s.mu.Unlock()
	}
	s.sink(map[string]any{"type": "native_event", "session_id": s.sessionID, "runtime_id": s.runtimeID, "provider": s.provider.id, "display_name": s.provider.display, "event_type": eventType, "payload": payload})
}

func (s *cliNativeSession) consume(v map[string]any) {
	if id, ok := v["session_id"].(string); ok && id != "" {
		s.setThreadID(id)
	}
	if id, ok := v["sessionID"].(string); ok && id != "" {
		s.setThreadID(id)
	}
	typ, _ := v["type"].(string)
	switch s.provider.mode {
	case "claude":
		s.consumeClaude(typ, v)
	case "pi":
		s.consumePi(typ, v)
	case "opencode":
		s.consumeOpenCode(typ, v)
	}
}

func (s *cliNativeSession) consumeClaude(typ string, v map[string]any) {
	if typ == "assistant" {
		msg, _ := v["message"].(map[string]any)
		blocks, _ := msg["content"].([]any)
		for _, raw := range blocks {
			b, _ := raw.(map[string]any)
			kind, _ := b["type"].(string)
			id, _ := b["id"].(string)
			switch kind {
			case "text":
				if text, _ := b["text"].(string); text != "" {
					s.emit("llm:content:delta", map[string]any{"content": text, "provider_item_id": id})
				}
			case "thinking":
				if text, _ := b["thinking"].(string); text != "" {
					s.emit("llm:thinking:delta", map[string]any{"content": text, "provider_item_id": id})
				}
			case "tool_use":
				s.emit("llm:tool_call:created", map[string]any{"id": id, "provider": s.provider.id, "provider_item_type": "tool_use", "function": map[string]any{"name": b["name"], "arguments": b["input"]}})
			}
		}
	}
	if typ == "result" {
		s.emit("llm:response:done", map[string]any{"status": "completed"})
	}
}

func (s *cliNativeSession) consumePi(typ string, v map[string]any) {
	if typ == "message_update" {
		evt, _ := v["assistantMessageEvent"].(map[string]any)
		kind, _ := evt["type"].(string)
		delta, _ := evt["delta"].(string)
		if delta != "" {
			if kind == "thinking_delta" {
				s.emit("llm:thinking:delta", map[string]any{"content": delta})
			} else if kind == "text_delta" {
				s.emit("llm:content:delta", map[string]any{"content": delta})
			}
		}
	}
	if typ == "tool_execution_start" {
		s.emit("llm:tool_call:created", map[string]any{"id": v["toolCallId"], "provider": s.provider.id, "provider_item_type": "tool", "function": map[string]any{"name": v["toolName"], "arguments": v["args"]}})
	}
	if typ == "tool_execution_end" {
		s.emit("tool:result:done", map[string]any{"tool_call_id": v["toolCallId"], "content": v["result"], "is_final_item": true})
	}
	if typ == "turn_end" {
		s.emit("llm:response:done", map[string]any{"status": "completed"})
	}
}

func (s *cliNativeSession) consumeOpenCode(typ string, v map[string]any) {
	part, _ := v["part"].(map[string]any)
	switch typ {
	case "text":
		if text, ok := part["text"].(string); ok && text != "" {
			s.emit("llm:content:delta", map[string]any{"content": text, "provider_item_id": part["id"]})
		}
	case "reasoning":
		if text, ok := part["text"].(string); ok && text != "" {
			s.emit("llm:thinking:delta", map[string]any{"content": text, "provider_item_id": part["id"]})
		}
	case "tool_use":
		state, _ := part["state"].(map[string]any)
		callID := part["callID"]
		if callID == nil || callID == "" {
			callID = part["id"]
		}
		arguments := state["input"]
		if arguments == nil {
			arguments = state["args"]
		}
		s.emit("llm:tool_call:created", map[string]any{
			"id": callID, "provider": s.provider.id, "provider_item_type": "tool",
			"function": map[string]any{"name": part["tool"], "arguments": arguments},
		})
		status, _ := state["status"].(string)
		if status == "completed" || status == "error" {
			content := state["output"]
			if content == nil {
				content = state["result"]
			}
			result := map[string]any{
				"tool_call_id":       callID,
				"content":            content,
				"status":             status,
				"provider":           s.provider.id,
				"provider_item_type": "tool",
				"provider_item":      part,
				"is_final_item":      true,
			}
			s.emit("tool:result:done", result)
		}
	case "step_finish":
		// OpenCode emits one step_finish after each model/tool step. A
		// tool-calls step is not the end of the user turn.
		reason, _ := part["reason"].(string)
		if reason == "tool-calls" || reason == "tool_calls" {
			return
		}
		s.emit("llm:response:done", map[string]any{"status": "completed", "reason": reason})
	case "error":
		s.emit("system:error", map[string]any{"message": v["error"]})
		s.emit("llm:response:done", map[string]any{"status": "failed", "error": v["error"]})
	}
}

func (s *cliNativeSession) setThreadID(id string) {
	s.mu.Lock()
	changed := (s.threadID == "" || s.threadID == s.sessionID) && s.threadID != id
	if changed {
		s.threadID = id
	}
	s.mu.Unlock()
	if changed && s.sink != nil {
		s.sink(map[string]any{
			"type": "native_event", "session_id": s.sessionID, "runtime_id": s.runtimeID,
			"provider": s.provider.id, "display_name": s.provider.display,
			"event_type": "native:thread", "payload": map[string]any{"thread_id": id},
		})
	}
}

var _ nativeProvider = cliNativeProvider{}
var _ nativeSession = (*cliNativeSession)(nil)

var nativeProviders = map[string]nativeProvider{
	"codex":    codexNativeProvider{},
	"claude":   cliNativeProvider{id: "claude", display: "Claude Code", protocol: "claude-stream-json", executable: "claude", mode: "claude"},
	"pi":       cliNativeProvider{id: "pi", display: "Pi", protocol: "pi-rpc", executable: "pi", mode: "pi"},
	"opencode": cliNativeProvider{id: "opencode", display: "OpenCode", protocol: "opencode-json", executable: "opencode", mode: "opencode"},
}
