package daemon

// Minimal Codex app-server adapter used by native agent sessions.
// The daemon owns the Codex process; the server only sends user text and
// receives normalized notifications over the existing daemon WebSocket.

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type nativeCodexParams struct {
	runtimeScope
	SessionID      string `json:"session_id"`
	RuntimeID      string `json:"runtime_id"`
	ThreadID       string `json:"thread_id,omitempty"`
	Message        string `json:"message"`
	Cwd            string `json:"cwd"`
	ApprovalPolicy string `json:"approval_policy,omitempty"`
	Context        string `json:"context,omitempty"`
}

type nativeCodexInitParams struct {
	runtimeScope
	SessionID string `json:"session_id"`
	RuntimeID string `json:"runtime_id"`
	Cwd       string `json:"cwd"`
}

type nativeCodexSession struct {
	writeMu       sync.Mutex
	process       *runningExecution
	closed        bool
	sessionID     string
	runtimeID     string
	cwd           string
	writableRoots []string
	cmd           *exec.Cmd
	stdin         io.WriteCloser
	mu            sync.Mutex
	nextID        int
	threadID      string
	turnActive    bool
	pending       map[int]chan nativeCodexResponse
}

func (s *nativeCodexSession) markTurnActive() {
	s.mu.Lock()
	s.turnActive = true
	s.mu.Unlock()
}

func (s *nativeCodexSession) takeTurnActive() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	active := s.turnActive
	s.turnActive = false
	return active
}

type nativeCancelParams struct {
	SessionID string `json:"session_id"`
}

type nativeRespondParams struct {
	SessionID string `json:"session_id"`
	RequestID int    `json:"request_id"`
	Result    any    `json:"result,omitempty"`
	Error     any    `json:"error,omitempty"`
}

type nativeCodexResponse struct {
	result json.RawMessage
	err    string
}

func (s *Server) nativeCodexChat(params nativeCodexParams) error {
	params.SessionID = strings.TrimSpace(params.SessionID)
	params.RuntimeID = strings.TrimSpace(params.RuntimeID)
	if params.SessionID == "" || params.RuntimeID == "" || strings.TrimSpace(params.Message) == "" {
		return fmt.Errorf("session_id, runtime_id and message are required")
	}
	if params.Cwd == "" {
		params.Cwd = s.workspace
	}
	cwd, err := filepath.Abs(params.Cwd)
	if err != nil {
		return fmt.Errorf("resolve native cwd: %w", err)
	}

	sess, err := s.getNativeSession(params.SessionID, params.RuntimeID, cwd, s.home, params.runtimeScope)
	if err != nil {
		return err
	}

	if sess.RuntimeID() != params.RuntimeID {
		return fmt.Errorf("session is already bound to native runtime %q", sess.RuntimeID())
	}
	if sess.ThreadID() == "" {
		if err := sess.Initialize(params.ThreadID, cwd); err != nil {
			return err
		}
	} else if sess.ThreadIDAuthoritative() && params.ThreadID != "" && params.ThreadID != sess.ThreadID() {
		return fmt.Errorf("native thread mismatch: daemon=%q request=%q", sess.ThreadID(), params.ThreadID)
	}
	message := params.Message
	if strings.TrimSpace(params.Context) != "" {
		message = params.Context + "\n\n" + message
	}
	return sess.Chat(message, params.ApprovalPolicy, nativeWritableRoots(cwd, s.home))
}

func (s *Server) getNativeSession(sessionID, runtimeID, cwd, userHome string, scope runtimeScope) (nativeSession, error) {
	s.nativeMu.Lock()
	defer s.nativeMu.Unlock()
	if scope.present() {
		gate := s.runtimeGateFor(scope.RuntimeSessionID)
		gate.mu.Lock()
		valid := gate.loadErr == nil && !gate.recoveryRequired && gate.record.Generation == scope.RuntimeGeneration && gate.record.State == "open"
		gate.mu.Unlock()
		if !valid {
			return nil, runtimeFailure("runtime_closed", "native runtime generation is fenced")
		}
	}
	if s.nativeSessions == nil {
		s.nativeSessions = make(map[string]nativeSession)
	}
	if sess := s.nativeSessions[sessionID]; sess != nil {
		if s.nativeScopes[sessionID] != scope {
			return nil, runtimeFailure("runtime_scope_mismatch", "native session belongs to another runtime generation")
		}
		return sess, nil
	}
	provider, err := nativeProviderFor(runtimeID)
	if err != nil {
		return nil, err
	}
	sess, err := provider.Start(sessionID, runtimeID, cwd, userHome, s.eventSink, func(cmd *exec.Cmd) (*runningExecution, error) { return s.startNativeScopedProcess(scope, cmd) })
	if err != nil {
		return nil, err
	}
	s.nativeSessions[sessionID] = sess
	if s.nativeScopes == nil {
		s.nativeScopes = make(map[string]runtimeScope)
	}
	s.nativeScopes[sessionID] = scope
	return sess, nil
}

func (s *Server) nativeCodexInit(params nativeCodexInitParams) (map[string]string, error) {
	if strings.TrimSpace(params.SessionID) == "" || strings.TrimSpace(params.RuntimeID) == "" {
		return nil, fmt.Errorf("session_id and runtime_id are required")
	}
	cwd := params.Cwd
	if cwd == "" {
		cwd = s.workspace
	}
	absCwd, err := filepath.Abs(cwd)
	if err != nil {
		return nil, fmt.Errorf("resolve native cwd: %w", err)
	}
	sess, err := s.getNativeSession(params.SessionID, params.RuntimeID, absCwd, s.home, params.runtimeScope)
	if err != nil {
		return nil, err
	}
	if err := sess.Initialize("", absCwd); err != nil {
		return nil, err
	}
	return map[string]string{"thread_id": sess.ThreadID()}, nil
}

func initializeNativeCodex(sess *nativeCodexSession) error {
	if _, err := sess.request("initialize", map[string]any{
		"clientInfo":   map[string]any{"name": "blade-daemon", "title": "Blade Daemon", "version": "0.1.0"},
		"capabilities": map[string]any{"experimentalApi": true},
	}); err != nil {
		return fmt.Errorf("codex initialize: %w", err)
	}
	return nil
}

func startNativeCodexThread(sess *nativeCodexSession, cwd string) error {
	result, err := sess.request("thread/start", map[string]any{
		"cwd": cwd, "developerInstructions": nil, "persistExtendedHistory": true,
		"approvalPolicy": "never",
		"sandbox":        "workspace-write",
	})
	if err != nil {
		return fmt.Errorf("codex thread/start: %w", err)
	}
	var started struct {
		Thread struct {
			ID string `json:"id"`
		} `json:"thread"`
	}
	if err := json.Unmarshal(result, &started); err != nil || started.Thread.ID == "" {
		return fmt.Errorf("codex thread/start returned no thread id")
	}
	sess.threadID = started.Thread.ID
	return nil
}

func resumeNativeCodex(sess *nativeCodexSession, threadID, cwd string) error {
	result, err := sess.request("thread/resume", map[string]any{
		"threadId": threadID, "cwd": cwd, "developerInstructions": nil,
		"approvalPolicy": "never",
		"sandbox":        "workspace-write",
	})
	if err != nil {
		return fmt.Errorf("codex thread/resume: %w", err)
	}
	var resumed struct {
		Thread struct {
			ID string `json:"id"`
		} `json:"thread"`
	}
	if err := json.Unmarshal(result, &resumed); err != nil || resumed.Thread.ID == "" {
		return fmt.Errorf("codex thread/resume returned no thread id")
	}
	sess.threadID = resumed.Thread.ID
	return nil
}

func nativeApprovalPolicy(policy string) string {
	if policy == "unlessTrusted" {
		return policy
	}
	return "never"
}

func nativeSandboxPolicy(writableRoots []string) map[string]any {
	return map[string]any{
		"type":          "workspaceWrite",
		"writableRoots": writableRoots,
	}
}

func nativeWritableRoots(cwd, userHome string) []string {
	roots := make([]string, 0, 2)
	for _, root := range []string{cwd, userHome} {
		root = strings.TrimSpace(root)
		if root == "" {
			continue
		}
		if absolute, err := filepath.Abs(root); err == nil {
			root = filepath.Clean(absolute)
		}
		duplicate := false
		for _, existing := range roots {
			if existing == root {
				duplicate = true
				break
			}
		}
		if !duplicate {
			roots = append(roots, root)
		}
	}
	return roots
}

func (s *Server) cancelNativeCodex(params nativeCancelParams) error {
	sessionID := strings.TrimSpace(params.SessionID)
	if sessionID == "" {
		return fmt.Errorf("session_id is required")
	}
	s.nativeMu.Lock()
	sess := s.nativeSessions[sessionID]
	s.nativeMu.Unlock()
	if sess == nil {
		return nil
	}
	if err := sess.Cancel(); err != nil {
		return err
	}
	s.nativeMu.Lock()
	if s.nativeSessions[sessionID] == sess {
		delete(s.nativeSessions, sessionID)
		delete(s.nativeScopes, sessionID)
	}
	s.nativeMu.Unlock()
	return nil
}

func (s *Server) nativeCodexRespond(params nativeRespondParams) error {
	if strings.TrimSpace(params.SessionID) == "" {
		return fmt.Errorf("session_id is required")
	}
	s.nativeMu.Lock()
	sess := s.nativeSessions[params.SessionID]
	s.nativeMu.Unlock()
	if sess == nil {
		return fmt.Errorf("native session not found")
	}
	return sess.Respond(params.RequestID, params.Result, params.Error)
}

func startNativeCodex(sessionID, runtimeID, cwd, userHome string, sink func(any), start nativeProcessStarter) (*nativeCodexSession, error) {
	path, err := exec.LookPath("codex")
	if err != nil {
		return nil, fmt.Errorf("codex executable not found: %w", err)
	}
	cmd := exec.Command(path, "app-server", "--listen", "stdio://")
	cmd.Dir = cwd
	cmd.Stderr = os.Stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, fmt.Errorf("codex stdout: %w", err)
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("codex stdin: %w", err)
	}
	process, err := start(cmd)
	if err != nil {
		return nil, fmt.Errorf("start codex: %w", err)
	}
	sess := &nativeCodexSession{
		process:       process,
		sessionID:     sessionID,
		runtimeID:     runtimeID,
		cwd:           cwd,
		writableRoots: nativeWritableRoots(cwd, userHome),
		cmd:           cmd,
		stdin:         stdin,
		pending:       make(map[int]chan nativeCodexResponse),
	}
	go func() { sess.readLoop(stdout, sink); finishNativeProcess(process) }()
	return sess, nil
}

func (s *nativeCodexSession) request(method string, params any) (json.RawMessage, error) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil, fmt.Errorf("native session is closed")
	}
	s.nextID++
	id := s.nextID
	ch := make(chan nativeCodexResponse, 1)
	s.pending[id] = ch
	payload, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": id, "method": method, "params": params,
	})
	s.mu.Unlock()
	if err == nil {
		err = s.writePayload(append(payload, '\n'))
	}
	if err != nil {
		s.mu.Lock()
		delete(s.pending, id)
		s.mu.Unlock()
		return nil, err
	}
	select {
	case response := <-ch:
		if response.err != "" {
			return nil, fmt.Errorf("%s", response.err)
		}
		return response.result, nil
	case <-time.After(30 * time.Second):
		s.mu.Lock()
		delete(s.pending, id)
		s.mu.Unlock()
		return nil, fmt.Errorf("codex app-server request timed out: %s", method)
	case <-context.Background().Done():
		return nil, context.Canceled
	}
}

func (s *nativeCodexSession) respond(id int, result any, rpcError any) error {
	payload := map[string]any{"jsonrpc": "2.0", "id": id}
	if rpcError != nil {
		payload["error"] = rpcError
	} else {
		payload["result"] = result
	}
	data, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return s.writePayload(data)
}

func (s *nativeCodexSession) readLoop(stdout io.Reader, sink func(any)) {
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		var msg map[string]json.RawMessage
		if json.Unmarshal(scanner.Bytes(), &msg) != nil {
			continue
		}
		// JSON-RPC notifications also have a method, but no id.  Only a
		// method+id pair is a provider request that requires a response.  The
		// previous method-only check turned notifications such as
		// thread/status/changed and turn/started into approval prompts.
		if rawMethod, hasMethod := msg["method"]; hasMethod && rawMethod != nil {
			if rawID, hasID := msg["id"]; hasID && rawID != nil {
				var id int
				if json.Unmarshal(rawID, &id) == nil {
					s.emitServerRequest(sink, msg)
					continue
				}
			}
		}
		if rawID, ok := msg["id"]; ok {
			var id int
			if json.Unmarshal(rawID, &id) == nil {
				s.mu.Lock()
				ch := s.pending[id]
				delete(s.pending, id)
				s.mu.Unlock()
				if ch != nil {
					response := nativeCodexResponse{}
					if rawErr, ok := msg["error"]; ok {
						response.err = string(rawErr)
					} else {
						response.result = msg["result"]
					}
					ch <- response
				}
				continue
			}
		}
		s.emitEvent(sink, msg)
	}
	// The provider is gone.  Failing the pending JSON-RPC calls is not enough:
	// once native_chat has been accepted the server no longer waits on an RPC,
	// it waits on the turn's terminal event.  Without one it keeps the session
	// "running" until the native turn timeout, and the user cannot send the
	// next message.  Announce the failure on the event channel too.
	s.mu.Lock()
	for id, ch := range s.pending {
		delete(s.pending, id)
		ch <- nativeCodexResponse{err: "codex app-server exited"}
	}
	s.mu.Unlock()
	// Only a turn that never reached its own terminal event needs this; a
	// provider shut down between turns must not mark the last answer failed.
	if s.takeTurnActive() {
		s.emitProviderExit(sink)
	}
}

func (s *nativeCodexSession) emitProviderExit(sink func(any)) {
	if sink == nil {
		return
	}
	emit := func(eventType string, payload map[string]any) {
		sink(map[string]any{
			"type": "native_event", "session_id": s.sessionID, "runtime_id": s.runtimeID,
			"event_type": eventType, "payload": payload,
		})
	}
	emit("system:error", map[string]any{"message": "codex app-server exited"})
	emit("llm:response:done", map[string]any{"loop_name": "root", "status": "failed"})
}

func (s *nativeCodexSession) emitServerRequest(sink func(any), msg map[string]json.RawMessage) {
	if sink == nil {
		return
	}
	var id int
	_ = json.Unmarshal(msg["id"], &id)
	method := ""
	_ = json.Unmarshal(msg["method"], &method)
	params := map[string]any{}
	_ = json.Unmarshal(msg["params"], &params)
	sink(map[string]any{
		"type": "native_request", "session_id": s.sessionID, "runtime_id": s.runtimeID,
		"request_id": id, "method": method, "params": params,
	})
}

func (s *nativeCodexSession) emitEvent(sink func(any), msg map[string]json.RawMessage) {
	if sink == nil {
		return
	}
	method := ""
	_ = json.Unmarshal(msg["method"], &method)
	params := map[string]any{}
	_ = json.Unmarshal(msg["params"], &params)
	eventType, payload := nativeCodexEvent(method, params)
	if eventType == "" {
		return
	}
	if eventType == "llm:response:done" {
		s.takeTurnActive()
	}
	sink(map[string]any{
		"type":       "native_event",
		"session_id": s.sessionID,
		"runtime_id": s.runtimeID,
		"event_type": eventType,
		"payload":    payload,
	})
}

func nativeCodexEvent(method string, params map[string]any) (string, map[string]any) {
	switch method {
	case "item/agentMessage/delta":
		text, _ := params["delta"].(string)
		payload := map[string]any{"loop_name": "root", "content": text}
		if id := nativeItemID(params); id != "" {
			payload["provider_item_id"] = id
		}
		nativeItemPhase(params, payload)
		return "llm:content:delta", payload
	case "item/reasoningSummaryTextDelta", "item/reasoning/summaryTextDelta":
		text, _ := params["delta"].(string)
		payload := map[string]any{"loop_name": "root", "content": text}
		if id := nativeItemID(params); id != "" {
			payload["provider_item_id"] = id
		}
		if index, ok := params["summaryIndex"]; ok {
			payload["summary_index"] = index
		}
		return "llm:thinking:delta", payload
	case "item/reasoning/textDelta":
		text, _ := params["delta"].(string)
		payload := map[string]any{"loop_name": "root", "content": text, "reasoning_kind": "raw"}
		if id := nativeItemID(params); id != "" {
			payload["provider_item_id"] = id
		}
		return "llm:thinking:delta", payload
	case "item/reasoning/summaryPartAdded":
		// This is a structural boundary, not a text delta. The final
		// reasoning item remains authoritative and is emitted on completion.
		return "", nil
	case "item/plan/delta":
		text, _ := params["delta"].(string)
		return "llm:thinking:delta", map[string]any{"loop_name": "root", "content": text}
	case "item/commandExecution/outputDelta":
		text, _ := params["delta"].(string)
		return "tool:result:delta", map[string]any{
			"loop_name": "root", "tool_call_id": nativeItemID(params), "content": text,
		}
	case "item/fileChange/patchUpdated":
		patch, _ := json.Marshal(params["patch"])
		return "tool:result:delta", map[string]any{
			"loop_name": "root", "tool_call_id": nativeItemID(params), "content": string(patch),
		}
	case "item/started", "item/commandExecution/started", "item/fileChange/started", "item/mcpToolCall/started":
		params = nativeItemParams(method, params)
		return nativeItemStarted(params)
	case "item/completed", "item/commandExecution/completed", "item/fileChange/completed", "item/mcpToolCall/completed":
		params = nativeItemParams(method, params)
		return nativeItemCompleted(params)
	case "turn/completed", "turn/aborted", "turn/interrupted":
		status, _ := params["status"].(string)
		if status == "" {
			if turn, ok := params["turn"].(map[string]any); ok {
				status, _ = turn["status"].(string)
			}
		}
		if status == "" && method != "turn/completed" {
			status = "interrupted"
		}
		payload := map[string]any{"loop_name": "root"}
		if status != "" {
			payload["status"] = status
		}
		return "llm:response:done", payload
	case "error":
		message := params["message"]
		if nested, ok := params["error"].(map[string]any); ok && nested["message"] != nil {
			message = nested["message"]
		}
		return "system:error", map[string]any{"message": fmt.Sprint(message)}
	default:
		return "", nil
	}
}

func nativeItemParams(method string, params map[string]any) map[string]any {
	if _, ok := params["item"]; ok {
		return params
	}
	itemType := ""
	switch {
	case strings.Contains(method, "commandExecution"):
		itemType = "commandExecution"
	case strings.Contains(method, "fileChange"):
		itemType = "fileChange"
	case strings.Contains(method, "mcpToolCall"):
		itemType = "mcpToolCall"
	}
	if itemType == "" {
		return params
	}
	copyParams := make(map[string]any, len(params)+1)
	for key, value := range params {
		copyParams[key] = value
	}
	item := make(map[string]any, len(params)+1)
	for key, value := range params {
		item[key] = value
	}
	item["type"] = itemType
	copyParams["item"] = item
	return copyParams
}

func nativeItemID(params map[string]any) string {
	if id, ok := params["itemId"].(string); ok {
		return id
	}
	if item, ok := params["item"].(map[string]any); ok {
		if id, ok := item["id"].(string); ok {
			return id
		}
	}
	return ""
}

func nativeItemPhase(params map[string]any, payload map[string]any) {
	if phase, ok := params["phase"].(string); ok && phase != "" {
		payload["phase"] = phase
		return
	}
	if item, ok := params["item"].(map[string]any); ok {
		if phase, ok := item["phase"].(string); ok && phase != "" {
			payload["phase"] = phase
		}
	}
}

func nativeItemStarted(params map[string]any) (string, map[string]any) {
	item, _ := params["item"].(map[string]any)
	itemType, _ := item["type"].(string)
	if itemType == "" || itemType == "userMessage" || itemType == "reasoning" || itemType == "agentMessage" {
		return "", nil
	}
	id, _ := item["id"].(string)
	name := "codex." + itemType
	args := map[string]any{}
	for _, key := range []string{"command", "cwd", "changes", "server", "tool", "arguments"} {
		if value, ok := item[key]; ok {
			args[key] = value
		}
	}
	return "llm:tool_call:created", map[string]any{
		"loop_name": "root", "id": id, "function": map[string]any{"name": name, "arguments": args},
		"provider": "codex", "provider_item_type": itemType,
	}
}

func nativeItemCompleted(params map[string]any) (string, map[string]any) {
	item, _ := params["item"].(map[string]any)
	itemType, _ := item["type"].(string)
	if itemType == "reasoning" {
		content := nativeReasoningText(item)
		if content == "" {
			return "", nil
		}
		return "llm:thinking:delta", map[string]any{
			"loop_name": "root", "content": content,
			"provider_item_id": item["id"], "is_final_item": true,
		}
	}
	if itemType == "userMessage" {
		return "", nil
	}
	if itemType == "agentMessage" {
		content, _ := item["text"].(string)
		if content == "" {
			return "", nil
		}
		payload := map[string]any{
			"loop_name": "root", "content": content,
			"provider_item_id": item["id"], "is_final_item": true,
		}
		nativeItemPhase(map[string]any{"item": item}, payload)
		return "llm:content:delta", payload
	}
	id, _ := item["id"].(string)
	content := item["aggregatedOutput"]
	if content == nil {
		content = item["output"]
	}
	if content == nil {
		content = item["status"]
	}
	payload := map[string]any{
		"loop_name": "root", "tool_call_id": id, "content": fmt.Sprint(content),
		"provider": "codex", "provider_item_type": itemType,
		"provider_item": item, "is_final_item": true,
	}
	if status, ok := item["status"].(string); ok {
		payload["status"] = status
	}
	if exitCode, ok := item["exitCode"]; ok {
		payload["exit_code"] = exitCode
	}
	if duration, ok := item["durationMs"]; ok {
		payload["duration_ms"] = duration
	}
	return "tool:result:done", payload
}

// Some Codex versions do not stream reasoning summary deltas.  They include
// the summary on item/completed instead, so preserve that user-visible
// reasoning without treating the reasoning item as a tool call.
func nativeReasoningText(item map[string]any) string {
	for _, key := range []string{"summary", "content", "text"} {
		if text := nativeReasoningValue(item[key]); text != "" {
			return text
		}
	}
	return ""
}

func nativeReasoningValue(value any) string {
	switch value := value.(type) {
	case string:
		return value
	case []any:
		var parts []string
		for _, part := range value {
			if text := nativeReasoningValue(part); text != "" {
				parts = append(parts, text)
			}
		}
		return strings.Join(parts, "")
	case map[string]any:
		if text, ok := value["text"].(string); ok {
			return text
		}
		for _, key := range []string{"summary", "content", "text"} {
			if text := nativeReasoningValue(value[key]); text != "" {
				return text
			}
		}
	}
	return ""
}

func (s *nativeCodexSession) writePayload(data []byte) error {
	s.mu.Lock()
	if s.closed || s.stdin == nil {
		s.mu.Unlock()
		return fmt.Errorf("native session is closed")
	}
	stdin := s.stdin
	s.mu.Unlock()
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := stdin.Write(data)
	return err
}
