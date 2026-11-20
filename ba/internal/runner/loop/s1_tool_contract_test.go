package loop

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/server"
)

type s1ToolThenAnswerModel struct {
	calls     int
	toolCalls []llm.ToolCall
	requests  []llm.Request
}

func (m *s1ToolThenAnswerModel) Complete(_ context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.calls++
	m.requests = append(m.requests, req)
	if m.calls == 1 {
		return llm.Message{Role: "assistant", ToolCalls: m.toolCalls}, nil
	}
	return llm.Message{Role: "assistant", Content: "done"}, nil
}
func s1Call(id, name string) llm.ToolCall {
	call := llm.ToolCall{ID: id, Type: "function"}
	call.Function.Name = name
	call.Function.Arguments = `{}`
	return call
}

type s1ResultCaptureTool struct {
	result ToolResult
	calls  []string
}

func (t *s1ResultCaptureTool) Call(_ context.Context, _, name, _ string, _ map[string]any) ToolResult {
	t.calls = append(t.calls, name)
	return t.result
}
func (*s1ResultCaptureTool) Close() error { return nil }

func TestS1TerminalPairsRemainingCallsWithoutDispatch(t *testing.T) {
	for _, kind := range []string{"same-batch", "fork-after-terminal", "submitted-error", "tool-error"} {
		t.Run(kind, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			calls := []llm.ToolCall{s1Call("submit-1", "submit_result")}
			if kind == "same-batch" {
				calls = append(calls, s1Call("bash-1", "Bash"))
			}
			if kind == "fork-after-terminal" {
				calls = append(calls, s1Call("fork-1", "Agent"))
			}
			result := ToolResult{Output: "submitted", Terminal: map[string]any{"answer": float64(42)}}
			if kind == "submitted-error" {
				result.Terminal = map[string]any{"err_msg": "无法完成"}
			}
			if kind == "tool-error" {
				result = ToolResult{Output: "invalid input", IsError: true}
			}
			model := &s1ToolThenAnswerModel{toolCalls: calls}
			tool := &s1ResultCaptureTool{result: result}
			engine.Model = model
			engine.Server = fakeServer{spec: serverapi.RunSpec{SessionID: "s1", UserID: "alice", MaxTurns: 2, Provider: serverapi.Provider{Model: "test"}, ToolNames: map[string]string{"submit_result": "headless:submit_result", "Bash": "builtin:Bash", "Agent": "fork:Agent"}, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`)}}
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return tool, nil
			}
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "terminal", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"task"`)}})
			if err := engine.Run(context.Background(), claim); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(tool.calls, []string{"headless:submit_result"}) {
				t.Fatalf("unwanted dispatch=%v", tool.calls)
			}
			expectedModelCalls := 1
			if kind == "tool-error" {
				expectedModelCalls = 2
			}
			if model.calls != expectedModelCalls {
				t.Fatalf("model calls=%d", model.calls)
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			var paired []string
			var last sessions.Entry
			for _, entry := range history.Entries {
				if entry.Kind == "run_end" {
					last = entry
				}
				var message map[string]any
				_ = json.Unmarshal(entry.Message, &message)
				if message["role"] == "tool" {
					paired = append(paired, message["tool_call_id"].(string))
					if message["tool_call_id"] != "submit-1" && message["_error"] != true {
						t.Fatalf("unexecuted result not marked error: %v", message)
					}
				}
			}
			wanted := []string{}
			for _, call := range calls {
				wanted = append(wanted, call.ID)
			}
			if !reflect.DeepEqual(paired, wanted) {
				t.Fatalf("paired=%v want=%v", paired, wanted)
			}
			status, finish := "completed", "terminal_tool"
			if kind == "submitted-error" {
				status = "failed"
			}
			if kind == "tool-error" {
				finish = "completed"
			}
			if string(last.Extra["status"]) != `"`+status+`"` || string(last.Extra["finish_reason"]) != `"`+finish+`"` {
				t.Fatalf("outcome=%+v", last)
			}
		})
	}
}

func TestS1ToolUIIsDetachedFromModelInput(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	model := &s1ToolThenAnswerModel{toolCalls: []llm.ToolCall{s1Call("render-1", "Render")}}
	engine.Model = model
	engine.Server = fakeServer{spec: serverapi.RunSpec{SessionID: "s1", UserID: "alice", MaxTurns: 2, Provider: serverapi.Provider{Model: "test"}, ToolNames: map[string]string{"Render": "custom:Render"}, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`)}}
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return resultTool{result: ToolResult{Output: `{"message":"rendered","_meta":{"ui":{"resourceHTML":"<html>large UI</html>","target":"inline","height":360}}}`}}, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "tool-ui", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"task"`)}})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	if len(model.requests) != 2 {
		t.Fatal("model never observed result")
	}
	request, _ := json.Marshal(model.requests[1].Messages)
	if strings.Contains(string(request), "large UI") || strings.Contains(string(request), "_meta") {
		t.Errorf("UI payload leaked to model: %s", request)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	var toolID string
	var ui sessions.Entry
	for _, entry := range history.Entries {
		if entry.Kind == "tool_ui" {
			ui = entry
		}
		var message map[string]any
		_ = json.Unmarshal(entry.Message, &message)
		if message["role"] == "tool" && message["tool_call_id"] == "render-1" {
			toolID = entry.ID
			var output map[string]any
			_ = json.Unmarshal([]byte(message["content"].(string)), &output)
			if !reflect.DeepEqual(output, map[string]any{"message": "rendered"}) {
				t.Errorf("tool history contains side channel: %v", output)
			}
		}
	}
	if toolID == "" || ui.Kind != "tool_ui" || ui.ParentID != toolID || !strings.Contains(string(ui.Extra["data"]), "large UI") {
		t.Fatalf("UI not separately preserved: tool=%s ui=%+v", toolID, ui)
	}
}

type s1SupplementModel struct {
	queue runner.Redis
	value any
	tools bool
	calls int
	last  []any
}

func (m *s1SupplementModel) Complete(ctx context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.calls++
	m.last = req.Messages
	if m.calls == 1 {
		payload, _ := json.Marshal(map[string]any{"run_id": "supplement", "message": m.value})
		if _, err := m.queue.SendCommand(ctx, "s1", runner.Command{ID: "supplement-input", Kind: "AppendInput", Payload: payload}); err != nil {
			return llm.Message{}, err
		}
		if m.tools {
			return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{s1Call("echo-1", "Echo")}}, nil
		}
		return llm.Message{Role: "assistant", Content: "first final answer"}, nil
	}
	return llm.Message{Role: "assistant", Content: "supplement answered"}, nil
}
func TestS1QueuedSupplementReachesModelExactlyOnce(t *testing.T) {
	var encodedPNG bytes.Buffer
	original := image.NewNRGBA(image.Rect(0, 0, 1, 1))
	original.SetNRGBA(0, 0, color.NRGBA{R: 255, A: 255})
	if err := png.Encode(&encodedPNG, original); err != nil {
		t.Fatal(err)
	}
	pngURL := "data:image/png;base64," + base64.StdEncoding.EncodeToString(encodedPNG.Bytes())
	for _, kind := range []string{"text", "images", "after-final"} {
		t.Run(kind, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			var value any = "请检查附图"
			if kind == "images" {
				value = []any{map[string]any{"type": "text", "text": "请检查附图"}, map[string]any{"type": "image_url", "image_url": map[string]any{"url": pngURL}}}
			}
			model := &s1SupplementModel{queue: queue, value: value, tools: kind != "after-final"}
			engine.Model = model
			limit := 2
			if kind == "after-final" {
				limit = 1
			}
			engine.Server = fakeServer{spec: serverapi.RunSpec{SessionID: "s1", UserID: "alice", MaxTurns: limit, Provider: serverapi.Provider{Model: "vision", SupportsVision: true}, ToolNames: map[string]string{"Echo": "builtin:Echo"}, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`)}}
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return resultTool{result: ToolResult{Output: "ok"}}, nil
			}
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "supplement", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"task"`)}})
			if err := engine.Run(context.Background(), claim); err != nil {
				t.Fatal(err)
			}
			if model.calls != 2 {
				t.Fatalf("supplement was lost after answer: model calls=%d", model.calls)
			}
			hits := 0
			for _, raw := range model.last {
				message, _ := raw.(map[string]any)
				encoded, _ := json.Marshal(message["content"])
				if !strings.Contains(string(encoded), "请检查附图") {
					continue
				}
				hits++
				if kind == "images" && !strings.Contains(string(encoded), "data:image/") {
					t.Fatalf("supplement image missing from model: %s", encoded)
				}
			}
			if hits != 1 {
				t.Fatalf("supplement repetitions=%d", hits)
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			persisted := 0
			for _, entry := range history.ActiveBranchEntries() {
				if entry.ID == "supplement-supplement-input" {
					persisted++
					if kind == "images" && strings.Contains(string(entry.Message), "base64,") {
						t.Fatal("history did not externalize supplement image")
					}
				}
			}
			if persisted != 1 {
				t.Fatalf("durable supplement count=%d", persisted)
			}
			end := history.Entries[len(history.Entries)-1]
			if end.Kind != "run_end" || string(end.Extra["status"]) != `"completed"` {
				t.Fatalf("outcome=%+v", end)
			}
		})
	}
}

func TestS1RealToolTracingPairsBoundedSuccessAndFailure(t *testing.T) {
	for _, failed := range []bool{false, true} {
		name := "success"
		if failed {
			name = "failure"
		}
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "trace.jsonl")
			t.Setenv("TRACING_BACKENDS", "jsonl")
			t.Setenv("BLADE_TRACE_JSONL_PATH", path)
			t.Setenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "")
			t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "")
			tracing, err := observability.NewTracing(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			engine, queue, _, _ := childRunFixture(t, false)
			engine.Tracing = tracing
			call := s1Call("echo-1", "Echo")
			call.Function.Arguments = `{"secret":"fixture-argument-value"}`
			model := &s1ToolThenAnswerModel{toolCalls: []llm.ToolCall{call}}
			engine.Model = model
			engine.Server = fakeServer{spec: serverapi.RunSpec{SessionID: "s1", UserID: "alice", MaxTurns: 2, Provider: serverapi.Provider{Model: "test"}, ToolNames: map[string]string{"Echo": "builtin:Echo"}, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`)}}
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return resultTool{result: ToolResult{Output: "fixture-result-body", IsError: failed}}, nil
			}
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "trace-run", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"task"`)}})
			if err := engine.Run(context.Background(), claim); err != nil {
				t.Fatal(err)
			}
			if err := tracing.Close(context.Background()); err != nil {
				t.Fatal(err)
			}
			raw, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(raw), "fixture-argument-value") || strings.Contains(string(raw), "fixture-result-body") {
				t.Fatal("diagnostic trace leaked unbounded tool input/output")
			}
			start, end := 0, 0
			for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
				var record map[string]any
				if err := json.Unmarshal([]byte(line), &record); err != nil {
					t.Fatal(err)
				}
				if record["event"] == "tool.start" {
					start++
					if record["tool_call_id"] != "echo-1" || record["tool_name"] != "builtin:Echo" || record["session_id"] != "s1" || record["chat_run_id"] != "trace-run" {
						t.Fatalf("tool start identity=%v", record)
					}
				}
				if record["event"] == "tool.end" {
					end++
					want := "ok"
					if failed {
						want = "error"
					}
					if record["status"] != want || record["is_error"] != failed || record["duration_ms"].(float64) < 0 {
						t.Fatalf("tool end outcome=%v", record)
					}
				}
			}
			if start != 1 || end != 1 || model.calls != 2 {
				t.Fatalf("trace=%d/%d model calls=%d", start, end, model.calls)
			}
		})
	}
}

func TestS1FileChangeNotificationFollowsDurableToolResult(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	model := &s1ToolThenAnswerModel{toolCalls: []llm.ToolCall{s1Call("write-1", "Write")}}
	engine.Model = model
	engine.Server = fakeServer{spec: serverapi.RunSpec{SessionID: "s1", UserID: "alice", MaxTurns: 2, Provider: serverapi.Provider{Model: "test"}, ToolNames: map[string]string{"Write": "builtin:Write"}, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`)}}
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return resultTool{result: ToolResult{Output: "written file", Metadata: map[string]any{"workspace_changed": true, "changed_paths": []string{"notes.txt"}}}}, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "file-change", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"task"`)}})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	reader := server.RunnerLogReader{Workspace: workspace, SessionID: "s1"}
	records, err := reader.Read(context.Background(), 0)
	if err != nil {
		t.Fatal(err)
	}
	seenResult, notified := false, false
	for _, record := range records {
		for _, event := range record["events"].([]map[string]any) {
			encoded, _ := json.Marshal(event)
			if event["type"] == "turn:snapshot" && strings.Contains(string(encoded), "written file") {
				seenResult = true
			}
			if event["type"] != "log:notification" {
				continue
			}
			payload := event["payload"].(map[string]any)
			inner := payload["event"].(map[string]any)
			if inner["type"] != "workspace:changed" {
				continue
			}
			if !seenResult {
				t.Fatal("workspace refreshed before tool result was visible")
			}
			data := inner["payload"].(map[string]any)
			paths, _ := json.Marshal(data["paths"])
			if data["tool_call_id"] != "write-1" || string(paths) != `["notes.txt"]` || data["function"].(map[string]any)["name"] != "builtin:Write" {
				t.Fatalf("file change event=%v", data)
			}
			notified = true
		}
		if record["kind"] == "workspace_change" {
			t.Fatal("ordinary file write manufactured a cwd change")
		}
	}
	if !notified {
		t.Fatal("file write never refreshed workspace UI")
	}
}

type s1OverflowThenToolModel struct {
	chatCalls, summaryCalls int
	requests                [][]any
}

func (m *s1OverflowThenToolModel) Complete(_ context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	first := req.Messages[0].(map[string]any)
	if strings.Contains(first["content"].(string), "上下文压缩助手") {
		m.summaryCalls++
		return llm.Message{Role: "assistant", Content: "rebuilt from archive-tip"}, nil
	}
	m.chatCalls++
	m.requests = append(m.requests, req.Messages)
	if m.chatCalls == 1 {
		return llm.Message{}, llm.ErrContextLengthExceeded
	}
	if m.chatCalls == 2 {
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{s1Call("echo-1", "Echo")}}, nil
	}
	return llm.Message{Role: "assistant", Content: "done"}, nil
}
func TestS1OverflowRebuildsContextWithoutRerunningTools(t *testing.T) {
	engine, queue, _, _ := childRunFixture(t, false)
	model := &s1OverflowThenToolModel{}
	tool := &s1ResultCaptureTool{result: ToolResult{Output: "once"}}
	engine.Model = model
	engine.Server = fakeServer{spec: serverapi.RunSpec{SessionID: "s1", UserID: "alice", MaxTurns: 2, Provider: serverapi.Provider{Model: "test", ContextWindow: 128000}, CompactionRatio: 0.75, ToolNames: map[string]string{"Echo": "builtin:Echo"}, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`)}}
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return tool, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "overflow-tools", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"task"`)}})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	if model.chatCalls != 3 || model.summaryCalls != 1 || len(tool.calls) != 1 {
		t.Fatalf("chat=%d summary=%d tools=%v", model.chatCalls, model.summaryCalls, tool.calls)
	}
	for _, req := range model.requests[1:] {
		raw, _ := json.Marshal(req)
		if !strings.Contains(string(raw), "rebuilt from archive-tip") || strings.Contains(string(raw), `"content":"start"`) {
			t.Fatalf("old context after compaction: %s", raw)
		}
	}
}

type s1MovingWorkspaceServer struct {
	fakeServer
	cwd     string
	commits int
}

func (s *s1MovingWorkspaceServer) RenderSystemSections(context.Context, serverapi.Lookup, serverapi.RunSpec) (string, error) {
	return "Current workspace: " + s.cwd, nil
}
func (s *s1MovingWorkspaceServer) CommitWorkspaceChange(context.Context, serverapi.Lookup, string) error {
	s.cwd = "/workspace/new"
	s.commits++
	return nil
}
func TestS1CommittedWorkspaceKeepsSystemPromptAndReturnsNewPath(t *testing.T) {
	engine, queue, _, _ := childRunFixture(t, false)
	model := &s1ToolThenAnswerModel{toolCalls: []llm.ToolCall{s1Call("cd-1", "CD")}}
	engine.Model = model
	remote := &s1MovingWorkspaceServer{cwd: "/workspace/old", fakeServer: fakeServer{spec: serverapi.RunSpec{SessionID: "s1", UserID: "alice", MaxTurns: 2, Provider: serverapi.Provider{Model: "test"}, ToolNames: map[string]string{"CD": "workspace:CD"}, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`)}}}
	engine.Server = remote
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return resultTool{result: ToolResult{Output: `{"workspace_path":"/workspace/new","changed":true,"files_copied":0}`, Metadata: map[string]any{"workspace_change": map[string]any{"to": "/workspace/new"}}, AppendRecords: []sessions.Entry{{Kind: "workspace_change", Extra: map[string]json.RawMessage{"data": json.RawMessage(`{"from":"/workspace/old","to":"/workspace/new"}`)}}}}}, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "cwd-prompt", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"task"`)}})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	if remote.commits != 1 || len(model.requests) != 2 {
		t.Fatalf("commits=%d requests=%d", remote.commits, len(model.requests))
	}
	for i, request := range model.requests {
		system := request.Messages[0].(map[string]any)
		if system["content"] != "Current workspace: /workspace/old" {
			t.Fatalf("request %d replaced the prepared system prompt: %v", i, system)
		}
	}
	var sawPath bool
	for _, raw := range model.requests[1].Messages[1:] {
		if message, ok := raw.(map[string]any); ok && message["role"] == "tool" {
			content, _ := message["content"].(string)
			sawPath = strings.Contains(content, "/workspace/new")
		}
	}
	if !sawPath {
		t.Fatal("next request missed the workspace change in the tool output")
	}
}
