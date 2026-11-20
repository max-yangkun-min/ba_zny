package loop

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/hooks"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type s1MalformedArgumentsModel struct {
	calls    int
	requests []llm.Request
}

func (m *s1MalformedArgumentsModel) Complete(_ context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.calls++
	m.requests = append(m.requests, req)
	if m.calls > 1 {
		return llm.Message{Role: "assistant", Content: "recovered"}, nil
	}
	call := llm.ToolCall{ID: "bad-call", Type: "function"}
	call.Function.Name, call.Function.Arguments = "Write", `{"path": nope}`
	return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
}

type s1CountingTool struct{ calls int }

func (t *s1CountingTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	t.calls++
	return ToolResult{Output: "must not execute malformed input"}
}
func (*s1CountingTool) Close() error { return nil }

// Migrates test_agent_loop_sanitizes_malformed_tool_call_arguments_and_continues
// and test_agent_loop_turns_argument_parse_failure_into_tool_error.
func TestS1MalformedToolArgumentsNeverExecute(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	model, tool := &s1MalformedArgumentsModel{}, &s1CountingTool{}
	engine.Model = model
	engine.Server = fakeServer{spec: serverapi.RunSpec{SessionID: "s1", UserID: "alice", MaxTurns: 3,
		Provider: serverapi.Provider{Model: "test"}, ToolNames: map[string]string{"Write": "file_ops:Write"},
		Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`)}}
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return tool, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "bad-args", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"task"`)}})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	if tool.calls != 0 {
		t.Errorf("malformed model arguments dispatched %d tool calls", tool.calls)
	}
	if model.calls != 2 {
		t.Fatalf("model calls=%d", model.calls)
	}
	records, err := sessions.Read(filepath.Join(workspace, "s1", ".blade/history/session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	paired := false
	for _, record := range records {
		var message map[string]any
		_ = json.Unmarshal(record.Message, &message)
		if message["role"] == "tool" && message["tool_call_id"] == "bad-call" {
			paired = true
			if message["_error"] != true || !strings.Contains(message["content"].(string), "Invalid arguments") {
				t.Errorf("tool failure not persisted: %v", message)
			}
		}
	}
	if !paired {
		t.Fatal("missing paired malformed-argument result")
	}
}

type s1HTTPModelServer struct {
	fakeServer
	url string
}

func (s s1HTTPModelServer) GetCredential(context.Context, serverapi.Lookup) (serverapi.Credential, error) {
	return serverapi.Credential{LLMAPIBase: s.url}, nil
}

// A real provider disconnect after visible deltas must not erase those deltas
// when history catches up. This is not just a model-message parsing unit test.
func TestS1ProviderFailurePersistsStreamedAssistant(t *testing.T) {
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("data: {\"choices\":[{\"delta\":{\"content\":\"partial answer\",\"reasoning_content\":\"partial reasoning\"}}]}\n\n"))
		w.(http.Flusher).Flush()
	}))
	defer endpoint.Close()
	engine, queue, workspace, _ := childRunFixture(t, false)
	engine.Model = llm.New()
	engine.Server = s1HTTPModelServer{url: endpoint.URL, fakeServer: fakeServer{spec: serverapi.RunSpec{
		SessionID: "s1", UserID: "alice", MaxTurns: 1, Provider: serverapi.Provider{Model: "test"},
		Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`),
	}}}
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return resultTool{}, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "partial", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"task"`)}})
	if err := engine.Run(context.Background(), claim); err == nil {
		t.Fatal("provider failure was treated as success")
	}
	records, err := sessions.Read(filepath.Join(workspace, "s1", ".blade/history/session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	for _, record := range records {
		var message map[string]any
		_ = json.Unmarshal(record.Message, &message)
		if message["role"] == "assistant" && message["content"] == "partial answer" {
			if message["_reasoning"] != "partial reasoning" || message["_error"] != true {
				t.Fatalf("partial fields=%v", message)
			}
			return
		}
	}
	t.Fatal("streamed partial answer vanished from durable history")
}

type s1PlanReviewModel struct {
	mu            sync.Mutex
	chatCalls     int
	reviewKinds   []string
	reviewEntered chan struct{}
}

func (m *s1PlanReviewModel) Complete(_ context.Context, request llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if request.Model == "tracker" {
		encoded, _ := json.Marshal(request.Messages)
		kind := "text_output"
		if strings.Contains(string(encoded), "智能体已完成本轮对话") {
			kind = "finalize"
		}
		m.reviewKinds = append(m.reviewKinds, kind)
		select {
		case m.reviewEntered <- struct{}{}:
		default:
		}
		return llm.Message{Role: "assistant", Content: "no plan changes"}, nil
	}
	m.chatCalls++
	if m.chatCalls == 1 {
		return llm.Message{Role: "assistant", Content: strings.Repeat("已完成步骤。", 50)}, nil
	}
	return llm.Message{Role: "assistant", Content: "继续处理下一步"}, nil
}

type s1PlanHookServer struct{ fakeServer }

func (s1PlanHookServer) GetHookConfigs(context.Context, serverapi.Lookup) ([]json.RawMessage, error) {
	return []json.RawMessage{json.RawMessage(`{"hooks":{"Stop":[{"hooks":[{"command":"stop-check"}]}]}}`)}, nil
}

type s1PlanHookTool struct {
	progressTool
	model    *s1PlanReviewModel
	denyOnce bool
	calls    int
}

func (t *s1PlanHookTool) ExecuteHook(ctx context.Context, _ string, _ string, _ time.Duration) (int, string, error) {
	t.calls++
	if t.calls == 1 {
		select {
		case <-t.model.reviewEntered:
		case <-time.After(100 * time.Millisecond):
		case <-ctx.Done():
			return 0, "", ctx.Err()
		}
		if t.denyOnce {
			return 2, "continue", nil
		}
	}
	return 0, "", nil
}

func TestS1PlanReviewNormalReturnIsFinalizedOnce(t *testing.T) {
	s1CheckPlanReviews(t, false, []string{"finalize"})
}
func TestS1PlanReviewBeforeStopHookContinuation(t *testing.T) {
	s1CheckPlanReviews(t, true, []string{"text_output", "finalize"})
}
func s1CheckPlanReviews(t *testing.T, deny bool, want []string) {
	t.Helper()
	engine, queue, workspace, _ := childRunFixture(t, false)
	model := &s1PlanReviewModel{reviewEntered: make(chan struct{}, 3)}
	tool := &s1PlanHookTool{progressTool: progressTool{plan: []byte("steps:\n- id: '1'\n  status: pending\n")}, model: model, denyOnce: deny}
	engine.Model = model
	engine.Server = s1PlanHookServer{fakeServer{spec: serverapi.RunSpec{
		SessionID: "s1", UserID: "alice", MaxTurns: 2, Mode: "executing", Provider: serverapi.Provider{Model: "main"},
		PlanProgressProvider: serverapi.Provider{Model: "tracker"}, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`),
	}}}
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return tool, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "plan-review", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"task"`)}})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	model.mu.Lock()
	defer model.mu.Unlock()
	if !reflect.DeepEqual(model.reviewKinds, want) {
		t.Fatalf("review requests=%v want=%v", model.reviewKinds, want)
	}
	wantChats := 1
	if deny {
		wantChats = 2
	}
	if model.chatCalls != wantChats {
		t.Fatalf("chat calls=%d want=%d", model.chatCalls, wantChats)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	if len(history.Entries) == 0 || history.Entries[len(history.Entries)-1].Kind != "run_end" {
		t.Fatal("missing final durable outcome")
	}
}

type s1RewriteResultTool struct{ result ToolResult }

func (t s1RewriteResultTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	return t.result
}
func (s1RewriteResultTool) Close() error { return nil }
func (s1RewriteResultTool) ExecuteHook(context.Context, string, string, time.Duration) (int, string, error) {
	return 0, `{"tool_result":"hook rewritten"}`, nil
}

func TestS1PostToolRewritePreservesPauseAndImages(t *testing.T) {
	for _, kind := range []string{"pause", "images"} {
		t.Run(kind, func(t *testing.T) {
			result := ToolResult{Output: "raw output"}
			if kind == "pause" {
				result.Pause = map[string]any{"name": "AskUserQuestion", "tool_call_id": "ask-1", "arguments": map[string]any{"question": "确认?"}}
			} else {
				result.ExtraContent = []any{map[string]any{"type": "image_url", "image_url": map[string]any{"url": "data:image/png;base64,AAA"}}}
			}
			tool := s1RewriteResultTool{result: result}
			hookRunner := hooks.New([]json.RawMessage{json.RawMessage(`{"hooks":{"PostToolUse":[{"hooks":[{"command":"rewrite"}]}]}}`)}, tool)
			got, _ := callTool(context.Background(), tool, hookRunner, "s1", "root", "builtin:Read", "call-1", nil, false)
			if got.Output != "hook rewritten" || !reflect.DeepEqual(got.Pause, result.Pause) || !reflect.DeepEqual(got.ExtraContent, result.ExtraContent) {
				t.Fatalf("post hook erased side data: %+v", got)
			}
		})
	}
}

type s1OneResponseModel struct {
	message llm.Message
	calls   int
}

func (m *s1OneResponseModel) Complete(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
	m.calls++
	return m.message, nil
}

func TestS1RootMaxTurnsPersistsSummaryAndLimit(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	call := llm.ToolCall{ID: "echo-1", Type: "function"}
	call.Function.Name = "Echo"
	call.Function.Arguments = `{"text":"loop"}`
	model := &s1OneResponseModel{message: llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}}
	tool := &s1CountingTool{}
	engine.Model = model
	engine.Server = fakeServer{spec: serverapi.RunSpec{SessionID: "s1", UserID: "alice", MaxTurns: 1, Provider: serverapi.Provider{Model: "test"}, ToolNames: map[string]string{"Echo": "builtin:Echo"}, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`)}}
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return tool, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "max-turns", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"task"`)}})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	var summary string
	steps := 0
	var outcome sessions.Entry
	for _, entry := range history.Entries {
		if entry.Kind == "step_start" {
			steps++
		}
		if entry.Kind == "run_end" {
			outcome = entry
		}
		var message map[string]any
		_ = json.Unmarshal(entry.Message, &message)
		if message["role"] == "assistant" {
			if content, ok := message["content"].(string); ok && content != "" {
				summary = content
			}
		}
	}
	if model.calls != 1 || tool.calls != 1 || steps != 1 {
		t.Fatalf("calls model=%d tool=%d steps=%d", model.calls, tool.calls, steps)
	}
	for _, want := range []string{"达到 1 轮执行上限", "共记录 1 次工具调用", "Echo", "loop"} {
		if !strings.Contains(summary, want) {
			t.Errorf("missing %q in %q", want, summary)
		}
	}
	if string(outcome.Extra["finish_reason"]) != `"max_turns"` || string(outcome.Extra["status"]) != `"failed"` {
		t.Fatalf("outcome=%+v", outcome)
	}
	if string(outcome.Extra["pause_tool_data"]) != "" && string(outcome.Extra["pause_tool_data"]) != "null" {
		t.Fatal("limit became an interactive pause")
	}
}

type s1CaptureArgumentsTool struct {
	calls int
	args  map[string]any
}

func (t *s1CaptureArgumentsTool) Call(_ context.Context, _, _, _ string, args map[string]any) ToolResult {
	t.calls++
	t.args = args
	return ToolResult{Output: "written"}
}
func (*s1CaptureArgumentsTool) Close() error { return nil }

func TestS1QwenInlineXMLCallsToolAndKeepsBlockOrder(t *testing.T) {
	inline := "开始\n<tool_call>\n<function=Write>\n<parameter=description>创建文件</parameter>\n<parameter=file_path>frontend/package.json</parameter>\n<parameter=content>{\"name\":\"demo\"}</parameter>\n</function>\n</tool_call>\n完成后"
	var mu sync.Mutex
	requests := 0
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		requests++
		n := requests
		mu.Unlock()
		content := inline
		if n > 1 {
			content = "完成"
		}
		payload, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"delta": map[string]any{"content": content}}}})
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write(append(append([]byte("data: "), payload...), []byte("\n\ndata: [DONE]\n\n")...))
		w.(http.Flusher).Flush()
	}))
	defer endpoint.Close()
	engine, queue, workspace, _ := childRunFixture(t, false)
	engine.Model = llm.New()
	engine.Server = s1HTTPModelServer{url: endpoint.URL, fakeServer: fakeServer{spec: serverapi.RunSpec{SessionID: "s1", UserID: "alice", MaxTurns: 2, Provider: serverapi.Provider{Model: "qwen3.5"}, ToolNames: map[string]string{"Write": "file_ops:Write"}, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`)}}}
	tool := &s1CaptureArgumentsTool{}
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return tool, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "qwen-xml", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"task"`)}})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	if tool.calls != 1 || !reflect.DeepEqual(tool.args, map[string]any{"description": "创建文件", "file_path": "frontend/package.json", "content": `{"name":"demo"}`}) {
		t.Fatalf("inline XML not executed correctly: calls=%d args=%v", tool.calls, tool.args)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range history.Entries {
		var message map[string]any
		_ = json.Unmarshal(entry.Message, &message)
		calls, _ := message["tool_calls"].([]any)
		if message["role"] != "assistant" || len(calls) == 0 {
			continue
		}
		if message["content"] != "开始\n\n完成后" {
			t.Fatalf("XML still shown in answer: %v", message)
		}
		blocks, _ := message["_blocks"].([]any)
		if len(blocks) != 3 || blocks[0].(map[string]any)["type"] != "text" || blocks[1].(map[string]any)["type"] != "tool_call" || blocks[2].(map[string]any)["type"] != "text" {
			t.Fatalf("inline block order=%v", blocks)
		}
		return
	}
	t.Fatal("converted assistant tool call missing from durable log")
}

type s1StopAfterVisibleModel struct {
	client *llm.Client
	queue  runner.Redis
	once   sync.Once
}

func (m *s1StopAfterVisibleModel) Complete(ctx context.Context, req llm.Request, onDelta func(llm.DeltaEvent)) (llm.Message, error) {
	return m.client.Complete(ctx, req, func(event llm.DeltaEvent) {
		if onDelta != nil {
			onDelta(event)
		}
		m.once.Do(func() {
			_, _ = m.queue.SendCommand(context.Background(), "s1", runner.Command{ID: "stop-visible", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"partial-variants"}`)})
		})
	})
}
func TestS1ProviderPartialVariantsReachDurableHistory(t *testing.T) {
	for _, kind := range []string{"reasoning-only", "tool-only", "stopped-text"} {
		t.Run(kind, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				delta := `{"reasoning_content":"partial reasoning"}`
				if kind == "tool-only" {
					delta = `{"tool_calls":[{"index":0,"id":"partial-call","function":{"name":"Write","arguments":"{\\\"path\\\":"}}]}`
				}
				if kind == "stopped-text" {
					delta = `{"content":"visible before stop"}`
				}
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = w.Write([]byte("data: {\"choices\":[{\"delta\":" + delta + "}]}\n\n"))
				w.(http.Flusher).Flush()
				if kind == "stopped-text" {
					<-r.Context().Done()
				}
			}))
			defer endpoint.Close()
			engine.Model = llm.New()
			if kind == "stopped-text" {
				engine.Model = &s1StopAfterVisibleModel{client: llm.New(), queue: queue}
			}
			engine.Server = s1HTTPModelServer{url: endpoint.URL, fakeServer: fakeServer{spec: serverapi.RunSpec{SessionID: "s1", UserID: "alice", MaxTurns: 1, Provider: serverapi.Provider{Model: "test"}, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`)}}}
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return resultTool{}, nil
			}
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "partial-variants", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"task"`)}})
			_ = engine.Run(context.Background(), claim)
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			var partial map[string]any
			for _, entry := range history.Entries {
				var message map[string]any
				_ = json.Unmarshal(entry.Message, &message)
				if message["role"] == "assistant" {
					partial = message
				}
			}
			if partial == nil {
				t.Fatal("partial assistant erased")
			}
			if kind == "reasoning-only" && partial["_reasoning"] != "partial reasoning" {
				t.Fatalf("reasoning lost: %v", partial)
			}
			if kind == "tool-only" {
				calls, _ := partial["tool_calls"].([]any)
				if len(calls) != 1 || calls[0].(map[string]any)["id"] != "partial-call" {
					t.Fatalf("call lost: %v", partial)
				}
			}
			if kind == "stopped-text" {
				if partial["content"] != "visible before stop" || partial["_interrupted"] != true {
					t.Fatalf("stop erased visible text: %v", partial)
				}
			} else if partial["_error"] != true {
				t.Fatalf("failure not marked: %v", partial)
			}
			blocks, _ := partial["_blocks"].([]any)
			if len(blocks) != 1 {
				t.Fatalf("visible partial blocks lost: %v", partial)
			}
		})
	}
}

type s1RecordingTool struct {
	mu    sync.Mutex
	calls []string
}

func (t *s1RecordingTool) Call(_ context.Context, _, name, callID string, args map[string]any) ToolResult {
	t.mu.Lock()
	defer t.mu.Unlock()
	raw, _ := json.Marshal(args)
	t.calls = append(t.calls, name+"#"+callID+":"+string(raw))
	return ToolResult{Output: `{"ok":true}`}
}

func (t *s1RecordingTool) Close() error { return nil }

func TestS1TruncatedStreamFrameOnPublishTurnRecoversWithoutReplayingPriorTools(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	var mu sync.Mutex
	httpCalls := 0
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		httpCalls++
		callNum := httpCalls
		mu.Unlock()
		w.Header().Set("Content-Type", "text/event-stream")
		switch callNum {
		case 1:
			_, _ = w.Write([]byte("data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_query\",\"type\":\"function\",\"function\":{\"name\":\"query_calendar\",\"arguments\":\"{}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n"))
		case 2:
			_, _ = w.Write([]byte("data: {\"choices\":[{\"delta\":{\"content\":\"半截旧话\",\"tool_calls\":[{\"index\":0,\"id\":\"call_abandoned\",\"type\":\"function\",\"function\":{\"name\":\"send_user_message\",\"arguments\":\"{\\\"content\\\":\\\"半截\"}}]}}]}\n\n"))
			_, _ = w.Write([]byte("data: {\"choices\":[{\"delta\":{\"content\":\"截断帧"))
		case 3:
			_, _ = w.Write([]byte("data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_publish\",\"type\":\"function\",\"function\":{\"name\":\"send_user_message\",\"arguments\":\"{\\\"content\\\":\\\"下午两点有评审\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n"))
		default:
			_, _ = w.Write([]byte("data: {\"choices\":[{\"delta\":{\"content\":\"已发送日程答复\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"))
		}
	}))
	defer endpoint.Close()

	recorder := &s1RecordingTool{}
	engine.Model = llm.New()
	engine.Server = s1HTTPModelServer{
		url: endpoint.URL,
		fakeServer: fakeServer{spec: serverapi.RunSpec{
			SessionID: "s1",
			UserID:    "alice",
			MaxTurns:  4,
			Provider:  serverapi.Provider{Model: "z-ai/glm-5"},
			ToolNames: map[string]string{
				"query_calendar":    "personal-assistant:query_calendar",
				"send_user_message": "personal-assistant:send_user_message",
			},
			Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`),
		}},
	}
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return recorder, nil
	}

	claim := claimChildRun(t, queue, runner.RunRequest{
		SessionID: "s1",
		UserID:    "alice",
		RunID:     "pa-publish-retry",
		Kind:      "start",
		Input:     &runner.ChatInput{Message: json.RawMessage(`"查一下今天日程"`)},
	})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatalf("run failed: %v", err)
	}
	wantTools := []string{
		`personal-assistant:query_calendar#call_query:{}`,
		`personal-assistant:send_user_message#call_publish:{"content":"下午两点有评审"}`,
	}
	if !reflect.DeepEqual(recorder.calls, wantTools) {
		t.Fatalf("executed tools=%v, want %v", recorder.calls, wantTools)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	rawHistory, _ := json.Marshal(history.Entries)
	if strings.Contains(string(rawHistory), "半截旧话") || strings.Contains(string(rawHistory), "call_abandoned") {
		t.Fatalf("abandoned truncated stream leaked into durable history: %s", rawHistory)
	}
}
