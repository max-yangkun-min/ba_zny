package loop

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/redis/go-redis/v9"
)

type childServer struct{ fakeServer }

type hookChildServer struct {
	childServer
	deny bool
}

func (s hookChildServer) GetHookConfigs(context.Context, serverapi.Lookup) ([]json.RawMessage, error) {
	if s.deny {
		return []json.RawMessage{json.RawMessage(`{"hooks":{"PreToolUse":[{"matcher":"^builtin:Read$","hooks":[{"command":"pre"}]}]}}`)}, nil
	}
	return []json.RawMessage{json.RawMessage(`{"hooks":{"PreToolUse":[{"matcher":"^builtin:Read$","hooks":[{"command":"pre"}]}],"PostToolUse":[{"matcher":"^builtin:Read$","hooks":[{"command":"post"}]}]}}`)}, nil
}

func (s hookChildServer) GetChildSpec(_ context.Context, _ serverapi.Lookup, loopName, _, _ string) (serverapi.ChildSpec, error) {
	return serverapi.ChildSpec{ContextLoopName: loopName, ContextAtoms: []serverapi.Atom{}, SystemPrompt: "child prompt", ToolNames: map[string]string{"Read": "builtin:Read"}}, nil
}

type hookedChildTool struct {
	mu     sync.Mutex
	calls  int
	args   map[string]any
	events []string
	deny   bool
}

func (t *hookedChildTool) Close() error { return nil }
func (t *hookedChildTool) Call(_ context.Context, _, _, _ string, args map[string]any) ToolResult {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.calls++
	t.args = args
	return ToolResult{Output: "read output"}
}
func (t *hookedChildTool) ExecuteHook(_ context.Context, command, payload string, _ time.Duration) (int, string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.events = append(t.events, command+":"+payload)
	if command == "pre" {
		if t.deny {
			return 2, "blocked", nil
		}
		return 0, `{"tool_input":{"file_path":"rewritten.txt"}}`, nil
	}
	return 0, `{"tool_result":"rewritten output"}`, nil
}

func TestChildToolUsesHooks(t *testing.T) {
	for _, deny := range []bool{true, false} {
		t.Run(map[bool]string{true: "deny", false: "rewrite"}[deny], func(t *testing.T) {
			engine, queue, _, model := childRunFixture(t, false)
			model.requestCase = "hooks"
			engine.Server = hookChildServer{engine.Server.(childServer), deny}
			tool := &hookedChildTool{deny: deny}
			var locks []*sync.Mutex
			engine.NewTools = func(ctx context.Context, _ serverapi.RunSpec, _ serverapi.Credential, _ map[string]string) (Tool, error) {
				locks = append(locks, PlanMutexFromContext(ctx))
				return tool, nil
			}
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
			if err := engine.Run(context.Background(), claim); err != nil {
				t.Fatal(err)
			}
			if len(locks) != 2 || locks[0] == nil || locks[0] != locks[1] {
				t.Fatalf("root and child tool factories received different plan locks: %v", locks)
			}
			tool.mu.Lock()
			defer tool.mu.Unlock()
			if deny {
				if tool.calls != 0 || len(tool.events) != 1 {
					t.Fatalf("calls=%d events=%v", tool.calls, tool.events)
				}
			} else if tool.calls != 1 || tool.args["file_path"] != "rewritten.txt" || len(tool.events) != 2 || !strings.Contains(tool.events[1], `"tool_result":"read output"`) {
				t.Fatalf("calls=%d args=%v events=%v", tool.calls, tool.args, tool.events)
			}
			encoded, _ := json.Marshal(model.childRequest)
			want := "rewritten output"
			if deny {
				want = "blocked"
			}
			if !strings.Contains(string(encoded), want) {
				t.Fatalf("child request=%s", encoded)
			}
		})
	}
}

type parentHookServer struct {
	childServer
	matcher  string
	prepared []string
}

func (s *parentHookServer) GetHookConfigs(context.Context, serverapi.Lookup) ([]json.RawMessage, error) {
	config := `{"hooks":{"PreToolUse":[{"matcher":"^` + s.matcher + `$","hooks":[{"command":"pre"}]}],"PostToolUse":[{"matcher":"^` + s.matcher + `$","hooks":[{"command":"post"}]}]}}`
	return []json.RawMessage{json.RawMessage(config)}, nil
}

func (s *parentHookServer) PrepareFlow(_ context.Context, _ serverapi.Lookup, skillID, _ string, _ map[string]any) (serverapi.FlowPlan, error) {
	s.prepared = append(s.prepared, skillID)
	return serverapi.FlowPlan{Label: "技能「" + skillID + "」", Steps: []serverapi.FlowStep{
		{ID: "s1", Type: "command", Shell: "echo done", Command: "echo done"}}}, nil
}

type parentHookModel struct {
	name        string
	parentCalls int
}

func (m *parentHookModel) Complete(_ context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	if len(req.Messages) > 0 && strings.Contains(req.Messages[0].(map[string]any)["content"].(string), "child prompt") {
		return llm.Message{Role: "assistant", Content: "child done"}, nil
	}
	m.parentCalls++
	if m.parentCalls == 1 {
		call := llm.ToolCall{ID: "special-1", Type: "function"}
		call.Function.Name = m.name
		if m.name == "Agent" {
			call.Function.Arguments = `{"description":"research","prompt":"original child"}`
		} else {
			call.Function.Arguments = `{"skill_id":"original/flow"}`
		}
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
	}
	return llm.Message{Role: "assistant", Content: "done"}, nil
}

type parentHookTool struct {
	mode          string
	kind          string
	events        []string
	workflowCalls int
}

func (t *parentHookTool) Close() error { return nil }
func (t *parentHookTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	return ToolResult{}
}
func (t *parentHookTool) RunFlowCommand(context.Context, string, map[string]string, time.Duration) (string, *int, bool, error) {
	t.workflowCalls++
	code := 0
	return "workflow done", &code, false, nil
}
func (t *parentHookTool) ExecuteHook(_ context.Context, command, payload string, _ time.Duration) (int, string, error) {
	t.events = append(t.events, command+":"+payload)
	if command == "pre" {
		if t.mode == "deny" {
			return 2, "blocked", nil
		}
		if t.kind == "fork:Agent" {
			return 0, `{"tool_input":{"description":"research","prompt":"rewritten child"}}`, nil
		}
		return 0, `{"tool_input":{"skill_id":"rewritten/flow"}}`, nil
	}
	return 0, `{"tool_result":"rewritten result"}`, nil
}

func TestParentSpecialToolsUseHooks(t *testing.T) {
	for _, kind := range []string{"fork:Agent", "workflow:run"} {
		for _, mode := range []string{"deny", "rewrite"} {
			t.Run(kind+"/"+mode, func(t *testing.T) {
				engine, queue, workspace, _ := childRunFixture(t, false)
				server := &parentHookServer{childServer: engine.Server.(childServer), matcher: kind}
				server.spec.ToolNames = map[string]string{"Agent": "fork:Agent", "Workflow": "workflow:run"}
				engine.Server = server
				tool := &parentHookTool{mode: mode, kind: kind}
				engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
					return tool, nil
				}
				model := &parentHookModel{name: "Agent"}
				if kind == "workflow:run" {
					model.name = "Workflow"
				}
				engine.Model = model
				claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
				if err := engine.Run(context.Background(), claim); err != nil {
					t.Fatal(err)
				}
				history, err := sessions.ReadRootHistoryAt(workspace, "s1")
				if err != nil {
					t.Fatal(err)
				}
				started, output := false, ""
				for _, entry := range history.Entries {
					started = started || entry.Kind == "loop_started" || entry.Kind == "workflow_run_started"
					if entry.Kind == "message" && strings.Contains(string(entry.Message), `"tool_call_id":"special-1"`) {
						output = string(entry.Message)
					}
				}
				if mode == "deny" {
					if started || len(server.prepared) != 0 || tool.workflowCalls != 0 || len(tool.events) != 1 || !strings.Contains(output, "blocked") {
						t.Fatalf("denied special tool started: started=%v prepared=%v calls=%d events=%v output=%s", started, server.prepared, tool.workflowCalls, tool.events, output)
					}
				} else {
					originalResult := "child done"
					if kind == "workflow:run" {
						originalResult = "workflow done"
					}
					if !started || len(tool.events) != 2 || !strings.Contains(tool.events[1], originalResult) || !strings.Contains(output, "rewritten result") {
						t.Fatalf("special hooks missing: started=%v events=%v output=%s", started, tool.events, output)
					}
					if kind == "workflow:run" {
						if len(server.prepared) != 1 || server.prepared[0] != "rewritten/flow" || tool.workflowCalls != 1 {
							t.Fatalf("workflow args/calls: %v %d", server.prepared, tool.workflowCalls)
						}
					} else {
						encoded, _ := json.Marshal(history.Entries)
						if !strings.Contains(string(encoded), "rewritten child") {
							t.Fatalf("child did not get rewritten prompt: %s", encoded)
						}
					}
				}
			})
		}
	}
}

type orderedParentModel struct {
	calls     []llm.ToolCall
	chatCalls int
}

func orderedToolCall(id, name, args string) llm.ToolCall {
	call := llm.ToolCall{ID: id, Type: "function"}
	call.Function.Name, call.Function.Arguments = name, args
	return call
}

func (m *orderedParentModel) Complete(_ context.Context, _ llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.chatCalls++
	if m.chatCalls == 1 {
		return llm.Message{Role: "assistant", ToolCalls: m.calls}, nil
	}
	return llm.Message{Role: "assistant", Content: "done"}, nil
}

type interruptedPostHookServer struct{ childServer }

func (interruptedPostHookServer) GetHookConfigs(context.Context, serverapi.Lookup) ([]json.RawMessage, error) {
	return []json.RawMessage{json.RawMessage(`{"hooks":{"PostToolUse":[{"matcher":"^builtin:Bash$","hooks":[{"command":"deny"}]}]}}`)}, nil
}

type interruptedPostHookTool struct {
	calls []string
	hooks int
}

func (t *interruptedPostHookTool) Close() error { return nil }
func (t *interruptedPostHookTool) Call(_ context.Context, _, _, id string, _ map[string]any) ToolResult {
	t.calls = append(t.calls, id)
	return ToolResult{Output: "execution channel disconnected", IsError: true, Interrupted: true}
}
func (t *interruptedPostHookTool) ExecuteHook(context.Context, string, string, time.Duration) (int, string, error) {
	t.hooks++
	return 2, "post hook denied", nil
}

func TestPostHookDenialKeepsUnknownToolOutcomeInterrupted(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	server := engine.Server.(childServer)
	server.spec.ToolNames = map[string]string{"Bash": "builtin:Bash"}
	engine.Server = interruptedPostHookServer{server}
	model := &orderedParentModel{calls: []llm.ToolCall{
		orderedToolCall("first", "Bash", `{}`),
		orderedToolCall("second", "Bash", `{}`),
	}}
	engine.Model = model
	tool := &interruptedPostHookTool{}
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return tool, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err := engine.Run(context.Background(), claim); err == nil || !strings.Contains(err.Error(), "tool execution state is unknown") {
		t.Fatalf("expected unknown execution outcome, got %v", err)
	}
	if model.chatCalls != 1 || len(tool.calls) != 1 || tool.calls[0] != "first" || tool.hooks != 1 {
		t.Fatalf("continued after unknown tool outcome: model=%d calls=%v hooks=%d", model.chatCalls, tool.calls, tool.hooks)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	var interrupted bool
	for _, entry := range history.Entries {
		if entry.Kind == "run_end" && string(entry.Extra["status"]) == `"interrupted"` {
			interrupted = true
		}
	}
	if !interrupted {
		t.Fatal("run did not persist interrupted status")
	}
}

func TestQuestionBeforeForkPairsUnstartedForkAsSkipped(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	server := engine.Server.(childServer)
	server.spec.ToolNames["AskUserQuestion"] = "builtin:AskUserQuestion"
	engine.Server = server
	model := &orderedParentModel{calls: []llm.ToolCall{
		orderedToolCall("ask", "AskUserQuestion", `{}`),
		orderedToolCall("fork", "Agent", `{"description":"research","prompt":"find it"}`),
	}}
	engine.Model = model
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	var forkResult string
	for _, entry := range history.Entries {
		if entry.Kind == "message" && strings.Contains(string(entry.Message), `"tool_call_id":"fork"`) {
			forkResult = string(entry.Message)
		}
		if entry.Kind == "loop_started" {
			t.Fatal("fork started while waiting for user answer")
		}
	}
	if !strings.Contains(forkResult, "正在等待用户回答，其余工具未执行") || !strings.Contains(forkResult, `"_error":true`) {
		t.Fatalf("fork was not paired as skipped error: %s", forkResult)
	}
}

type credentialCaptureServer struct {
	childServer
	models []string
}

func (s *credentialCaptureServer) GetCredential(_ context.Context, lookup serverapi.Lookup) (serverapi.Credential, error) {
	var input struct {
		ModelOverride string `json:"model_override"`
	}
	_ = json.Unmarshal(lookup.Input, &input)
	s.models = append(s.models, input.ModelOverride)
	return serverapi.Credential{LLMAPIBase: "http://llm", LLMAPIKey: input.ModelOverride}, nil
}

func TestParentHistorySummaryHidesReadContents(t *testing.T) {
	history := []any{
		map[string]any{"role": "assistant", "tool_calls": []any{
			map[string]any{"id": "read-1", "function": map[string]any{"name": "Read", "arguments": `{"file_path":"notes.txt"}`}},
		}},
		map[string]any{"role": "tool", "tool_call_id": "read-1", "content": "private file body"},
	}
	summary := parentHistorySummary(history)
	if !strings.Contains(summary, "notes.txt") || strings.Contains(summary, "private file body") {
		t.Fatalf("unexpected parent summary: %q", summary)
	}
}

func (s childServer) GetChildSpec(_ context.Context, _ serverapi.Lookup, loopName, _, _ string) (serverapi.ChildSpec, error) {
	return serverapi.ChildSpec{SystemPrompt: "child prompt", ToolNames: map[string]string{"AskUserQuestion": "builtin:AskUserQuestion"},
		Tools:           []json.RawMessage{json.RawMessage(`{"type":"function","function":{"name":"AskUserQuestion"}}`)},
		ContextLoopName: loopName,
		ContextAtoms:    []serverapi.Atom{{Name: "child-context", Order: 1, Status: "present", Value: &serverapi.ContextValue{Source: map[string]any{"kind": "test", "key": "one", "form": "snapshot"}, Content: "child context"}}}}, nil
}

type childModel struct {
	mu             sync.Mutex
	parentCalls    int
	childCalls     int
	pause          bool
	pauseBoth      bool
	parallel       bool
	mixed          bool
	pausedOnce     bool
	pausedByPrompt map[string]bool
	requestCase    string
	childRequest   []any
}

func (m *childModel) Complete(_ context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	isChild := len(req.Messages) > 0 && strings.Contains(req.Messages[0].(map[string]any)["content"].(string), "child prompt")
	m.mu.Lock()
	defer m.mu.Unlock()
	if isChild {
		m.childCalls++
		if m.requestCase != "" {
			if m.childCalls == 1 {
				calls := []llm.ToolCall{{ID: "read-1", Type: "function"}}
				calls[0].Function.Name, calls[0].Function.Arguments = "Read", `{}`
				if m.requestCase == "mixed" {
					question := llm.ToolCall{ID: "question-1", Type: "function"}
					question.Function.Name, question.Function.Arguments = "AskUserQuestion", `{}`
					calls = append([]llm.ToolCall{question}, calls...)
				}
				content := ""
				if m.requestCase == "max_turns" {
					content = "查找中"
				}
				return llm.Message{Role: "assistant", Content: content, ToolCalls: calls, Reasoning: "check first"}, nil
			}
			m.childRequest = req.Messages
			return llm.Message{Role: "assistant", Content: "child done"}, nil
		}
		encoded, _ := json.Marshal(req.Messages)
		if m.pauseBoth {
			key, questionID := "find it", "question-1"
			if strings.Contains(string(encoded), "draft it") {
				key, questionID = "draft it", "question-2"
			}
			if m.pausedByPrompt == nil {
				m.pausedByPrompt = map[string]bool{}
			}
			if !m.pausedByPrompt[key] {
				m.pausedByPrompt[key] = true
				call := llm.ToolCall{ID: questionID, Type: "function"}
				call.Function.Name, call.Function.Arguments = "AskUserQuestion", `{"questions":[{"question":"Choose?"}]}`
				return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
			}
		}
		if m.pause && !m.pausedOnce && ((!m.parallel && m.childCalls == 1) || (m.parallel && strings.Contains(string(encoded), "find it"))) {
			m.pausedOnce = true
			call := llm.ToolCall{ID: "question-1", Type: "function"}
			call.Function.Name, call.Function.Arguments = "AskUserQuestion", `{"questions":[{"question":"Choose?"}]}`
			return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
		}
		return llm.Message{Role: "assistant", Content: "child done"}, nil
	}
	m.parentCalls++
	if m.parentCalls == 1 {
		if m.mixed {
			calls := []llm.ToolCall{}
			for _, item := range []struct{ id, name, args string }{
				{"read-before", "Read", `{"file_path":"before.txt"}`},
				{"agent-1", "Agent", `{"description":"research","prompt":"find it"}`},
				{"read-between", "Read", `{"file_path":"between.txt"}`},
				{"agent-2", "Agent", `{"description":"write","prompt":"draft it"}`},
			} {
				call := llm.ToolCall{ID: item.id, Type: "function"}
				call.Function.Name, call.Function.Arguments = item.name, item.args
				calls = append(calls, call)
			}
			return llm.Message{Role: "assistant", ToolCalls: calls}, nil
		}
		call := llm.ToolCall{ID: "agent-1", Type: "function"}
		call.Function.Name, call.Function.Arguments = "Agent", `{"description":"research","prompt":"find it"}`
		if m.parallel {
			second := llm.ToolCall{ID: "agent-2", Type: "function"}
			second.Function.Name, second.Function.Arguments = "Agent", `{"description":"write","prompt":"draft it"}`
			return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call, second}}, nil
		}
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
	}
	return llm.Message{Role: "assistant", Content: "parent done"}, nil
}

type childTool struct{}

func (childTool) Close() error { return nil }
func (childTool) Call(_ context.Context, _, name, callID string, _ map[string]any) ToolResult {
	if name == "builtin:AskUserQuestion" {
		return ToolResult{Pause: map[string]any{"name": name, "tool_call_id": callID}}
	}
	if name == "builtin:Read" {
		return ToolResult{Output: "file read"}
	}
	return ToolResult{Output: "unexpected tool", IsError: true}
}

func childRunFixture(t *testing.T, pause bool) (*Engine, runner.Redis, string, *childModel) {
	t.Helper()
	redisServer, err := miniredis.Run()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(redisServer.Close)
	client := redis.NewClient(&redis.Options{Addr: redisServer.Addr()})
	t.Cleanup(func() { _ = client.Close() })
	queue := runner.Redis{Client: client}
	if err := queue.Init(context.Background()); err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Append(context.Background(), sessions.Entry{Kind: "message", ID: "user-1", LoopName: "root",
		Message: json.RawMessage(`{"role":"user","content":"start"}`)}); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	model := &childModel{pause: pause}
	spec := serverapi.RunSpec{SessionID: "s1", UserID: "alice", Provider: serverapi.Provider{Model: "test"},
		SystemPrompt: "root prompt", MaxTurns: 5, BranchTip: "user-1", ToolNames: map[string]string{"Agent": "fork:Agent"},
		Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice","model":"test"}`)}
	engine := &Engine{Redis: queue, Server: childServer{fakeServer{spec: spec}}, Model: model,
		NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
			return childTool{}, nil
		},
		Workspace: workspace, RunnerID: "runner-1", UserLimit: 2}
	return engine, queue, workspace, model
}

func claimChildRun(t *testing.T, queue runner.Redis, req runner.RunRequest) runner.PendingRun {
	t.Helper()
	ctx := context.Background()
	if _, err := queue.SubmitRun(ctx, req); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claim=%v err=%v", claims, err)
	}
	return claims[0]
}

func TestChildRequestReplaysReasoningAfterTool(t *testing.T) {
	engine, queue, _, model := childRunFixture(t, false)
	model.requestCase = "reasoning"
	server := engine.Server.(childServer)
	server.spec.Provider.RequiresReasoningReplay = true
	server.spec.Provider.ReplayAssistantReasoningContent = true
	engine.Server = server
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	if model.childCalls != 2 {
		t.Fatalf("child calls=%d", model.childCalls)
	}
	var replayed bool
	for _, item := range model.childRequest {
		message, ok := item.(map[string]any)
		if ok && message["role"] == "assistant" && message["reasoning_content"] == "check first" && message["_reasoning"] == nil {
			replayed = true
		}
	}
	if !replayed {
		t.Fatalf("child request did not replay reasoning: %#v", model.childRequest)
	}
}

func TestChildMaxTurnsSummaryIsPersistedAndReturnedToParent(t *testing.T) {
	engine, queue, workspace, model := childRunFixture(t, false)
	model.requestCase = "max_turns"
	server := engine.Server.(childServer)
	server.spec.MaxTurns = 1
	engine.Server = server
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	if model.childCalls != 1 {
		t.Fatalf("child calls=%d", model.childCalls)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	var summary, parentResult, loopResult string
	for _, entry := range entries {
		if entry.Kind == "message" {
			var message struct {
				Role       string `json:"role"`
				Content    string `json:"content"`
				ToolCallID string `json:"tool_call_id"`
			}
			if json.Unmarshal(entry.Message, &message) != nil {
				t.Fatalf("invalid message: %s", entry.Message)
			}
			if entry.LoopName != "root" && message.Role == "assistant" && strings.Contains(message.Content, "轮执行上限") {
				summary = message.Content
			}
			if entry.LoopName == "root" && message.ToolCallID == "agent-1" {
				parentResult = message.Content
			}
		}
		if entry.Kind == "loop_ended" {
			_ = json.Unmarshal(entry.Extra["result"], &loopResult)
		}
	}
	if !strings.Contains(summary, "因达到 1 轮执行上限") || !strings.Contains(summary, "共记录 1 次工具调用") ||
		!strings.Contains(summary, "最后输出预览:\n  查找中") || !strings.Contains(summary, "Read") ||
		parentResult != summary || loopResult != summary {
		t.Fatalf("summary=%q parent=%q loop=%q", summary, parentResult, loopResult)
	}
}

func persistChildAnswer(t *testing.T, workspace, toolCallID, value string) {
	t.Helper()
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	var loopName string
	for _, question := range sessions.PendingQuestions(history) {
		if question.ToolCallID == toolCallID {
			loopName = question.LoopName
			break
		}
	}
	if loopName == "" {
		t.Fatalf("pending child question %s not found", toolCallID)
	}
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(map[string]any{"tool_call_id": toolCallID, "answer": value})
	_, err = writer.Append(context.Background(), sessions.Entry{Kind: "ask_user_answer", ID: newID("answer"),
		ParentID: history.ActiveBranch, LoopName: loopName, Extra: map[string]json.RawMessage{"data": data}})
	if err != nil {
		writer.Close()
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestChildResumeRepairsOtherCallsInPausedBatch(t *testing.T) {
	engine, queue, workspace, model := childRunFixture(t, false)
	model.requestCase = "mixed"
	first := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err := engine.Run(context.Background(), first); err != nil {
		t.Fatal(err)
	}
	persistChildAnswer(t, workspace, "question-1", "yes")
	second := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r2", Kind: "start"})
	if err := engine.Run(context.Background(), second); err != nil {
		t.Fatal(err)
	}
	paired := map[string]string{}
	parentSeen := false
	for _, item := range model.childRequest {
		message, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if message["role"] == "user" && message["content"] == "start" {
			parentSeen = true
		}
		if message["role"] != "tool" {
			continue
		}
		id, _ := message["tool_call_id"].(string)
		paired[id], _ = message["content"].(string)
	}
	if !parentSeen || paired["question-1"] != "yes" || !strings.Contains(paired["read-1"], "执行已被中止") {
		t.Fatalf("unpaired child resume request: %#v", model.childRequest)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.LoopName == "root" || entry.Kind != "message" {
			continue
		}
		if strings.Contains(string(entry.Message), `"tool_call_id":"read-1"`) && strings.Contains(string(entry.Message), `"role":"tool"`) {
			t.Fatal("synthetic request repair was written to history")
		}
	}
}

func TestChildLoopRecordsAndPairsParentCall(t *testing.T) {
	engine, queue, workspace, model := childRunFixture(t, false)
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	counts := map[string]int{}
	for _, entry := range entries {
		counts[entry.Kind]++
	}
	if counts["loop_started"] != 1 || counts["loop_ended"] != 1 || counts["run_end"] != 1 || model.parentCalls != 2 || model.childCalls != 1 {
		t.Fatalf("records=%v parent=%d child=%d", counts, model.parentCalls, model.childCalls)
	}
	if counts["run_timing"] != 1 {
		t.Fatalf("child timing missing: %v", counts)
	}
	if counts["context"] != 1 {
		t.Fatalf("child context was not persisted: %v", counts)
	}
	var loopName string
	var historyTiming map[string]any
	for _, entry := range entries {
		if entry.Kind == "loop_started" {
			loopName = entry.LoopName
		}
		if entry.Kind == "message" && entry.LoopName == "root" && strings.Contains(string(entry.Message), `"tool_call_id":"agent-1"`) && !strings.Contains(string(entry.Message), "child done") {
			t.Fatalf("parent was paired before child completion: %s", entry.Message)
		}
		if entry.Kind == "run_timing" {
			var timing map[string]any
			if json.Unmarshal(entry.Extra["data"], &timing) != nil || timing["scope"] != "subagent" ||
				timing["parent_fork_tool_call_id"] != "agent-1" || timing["status"] != "completed" {
				t.Fatalf("unexpected timing: %s", entry.Extra["data"])
			}
			historyTiming = timing
		}
	}
	if !strings.HasPrefix(loopName, "agent:") {
		t.Fatalf("child loop name=%q", loopName)
	}
	events, err := queue.Client.XRange(context.Background(), "sess:{s1}:evt", "-", "+").Result()
	if err != nil {
		t.Fatal(err)
	}
	live := map[string]map[string]any{}
	for _, event := range events {
		encoded, _ := event.Values["payload"].(string)
		var value runner.Event
		if json.Unmarshal([]byte(encoded), &value) != nil {
			continue
		}
		if value.Kind == "agent:start" || value.Kind == "agent:end" || value.Kind == "loop:child_pause" {
			t.Fatalf("child fact bypassed durable record: %s", value.Kind)
		}
		var record map[string]any
		if json.Unmarshal(value.Payload, &record) != nil {
			continue
		}
		for _, derived := range projections.EventsFromRecord(record) {
			if derived.Type == "agent:start" || derived.Type == "agent:end" {
				live[derived.Type] = derived.Payload
			}
		}
	}
	start, end := live["agent:start"], live["agent:end"]
	if start == nil || end == nil || historyTiming == nil {
		t.Fatalf("missing live/history child timing: %v %v", live, historyTiming)
	}
	for liveField, historyField := range map[string]string{
		"run_id": "run_id", "started_at": "started_at", "parent_fork_tool_call_id": "parent_fork_tool_call_id",
	} {
		if start[liveField] != historyTiming[historyField] {
			t.Fatalf("%s live=%v history=%v", liveField, start[liveField], historyTiming[historyField])
		}
	}
	if start["loop_name"] != loopName || end["loop_name"] != loopName ||
		end["run_status"] != historyTiming["status"] || end["run_duration_ms"] != historyTiming["duration_ms"] ||
		end["parent_fork_tool_call_id"] != historyTiming["parent_fork_tool_call_id"] {
		t.Fatalf("child live/history fields differ: start=%v end=%v timing=%v", start, end, historyTiming)
	}
}

// parallelChildBarrier holds both child model requests until the test has
// observed them. A serialized implementation cannot pass by merely creating
// two completed child records after one another.
type parallelChildBarrier struct {
	delegate Model
	started  chan string
	release  chan struct{}
}

func (m parallelChildBarrier) Complete(ctx context.Context, req llm.Request, onDelta func(llm.DeltaEvent)) (llm.Message, error) {
	isChild := len(req.Messages) > 0 && strings.Contains(req.Messages[0].(map[string]any)["content"].(string), "child prompt")
	if isChild {
		encoded, _ := json.Marshal(req.Messages)
		prompt := "find it"
		if strings.Contains(string(encoded), "draft it") {
			prompt = "draft it"
		}
		select {
		case m.started <- prompt:
		case <-ctx.Done():
			return llm.Message{}, ctx.Err()
		}
		select {
		case <-m.release:
		case <-ctx.Done():
			return llm.Message{}, ctx.Err()
		}
	}
	return m.delegate.Complete(ctx, req, onDelta)
}

func TestParallelChildrenShareOrderedHistory(t *testing.T) {
	engine, queue, workspace, model := childRunFixture(t, false)
	model.parallel = true
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	started := make(chan string, 2)
	release := make(chan struct{})
	engine.Model = parallelChildBarrier{delegate: model, started: started, release: release}
	finished := make(chan error, 1)
	go func() { finished <- engine.Run(ctx, claim) }()
	seen := map[string]bool{}
	for len(seen) < 2 {
		select {
		case prompt := <-started:
			seen[prompt] = true
		case err := <-finished:
			t.Fatalf("run ended before both children were active: %v (started=%v)", err, seen)
		case <-ctx.Done():
			t.Fatalf("children did not run concurrently: %v", seen)
		}
	}
	close(release)
	if err := <-finished; err != nil {
		t.Fatal(err)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	loops, ended := 0, 0
	for _, entry := range entries {
		if entry.Kind == "loop_started" {
			loops++
		}
		if entry.Kind == "loop_ended" {
			ended++
		}
	}
	if loops != 2 || ended != 2 || model.childCalls != 2 {
		t.Fatalf("parallel children: started=%d ended=%d calls=%d", loops, ended, model.childCalls)
	}
}

func TestAdjacentForksKeepValidChildAndInvalidArguments(t *testing.T) {
	for _, test := range []struct{ name, arguments string }{
		{"malformed-json", `{"prompt":]}`},
		{"non-object", `[]`},
	} {
		t.Run(test.name, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			model := &orderedParentModel{calls: []llm.ToolCall{
				orderedToolCall("valid-child", "Agent", `{"description":"research","prompt":"find it"}`),
				orderedToolCall("invalid-child", "Agent", test.arguments),
			}}
			engine.Model = model
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			// The valid fork starts a goroutine before the parent rejects the
			// next fork. Both result writes must use the same mutex; Wait only
			// orders the later reads, not these two writes, even on a fast run.
			if err := engine.Run(ctx, claim); err != nil {
				t.Fatal(err)
			}
			entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
			if err != nil {
				t.Fatal(err)
			}
			started, ended := 0, 0
			type toolMessage struct {
				Role       string `json:"role"`
				ToolCallID string `json:"tool_call_id"`
				Content    string `json:"content"`
				IsError    bool   `json:"_error"`
			}
			var results []toolMessage
			for _, entry := range entries {
				if entry.Kind == "loop_started" {
					started++
				}
				if entry.Kind == "loop_ended" {
					ended++
				}
				if entry.Kind == "message" && entry.LoopName == "root" {
					var message toolMessage
					if err := json.Unmarshal(entry.Message, &message); err != nil {
						t.Fatal(err)
					}
					if message.Role == "tool" {
						results = append(results, message)
					}
				}
			}
			if started != 1 || ended != 1 || model.chatCalls != 3 {
				t.Fatalf("only the valid child should execute: started=%d ended=%d model calls=%d", started, ended, model.chatCalls)
			}
			if len(results) != 2 || results[0].ToolCallID != "valid-child" || results[0].Content != "done" || results[0].IsError ||
				results[1].ToolCallID != "invalid-child" || !results[1].IsError || !strings.Contains(results[1].Content, "Invalid arguments for tool 'Agent'") {
				t.Fatalf("fork results must remain paired and ordered: %+v", results)
			}
		})
	}
}

func TestForksAfterOtherToolsSeeEarlierResults(t *testing.T) {
	engine, queue, workspace, model := childRunFixture(t, false)
	model.mixed = true
	server := engine.Server.(childServer)
	server.spec.ToolNames["Read"] = "builtin:Read"
	engine.Server = server
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	summaries := map[string]string{}
	for _, entry := range entries {
		if entry.Kind != "loop_started" {
			continue
		}
		var spec childSpec
		if err := json.Unmarshal(entry.Extra["loop_spec"], &spec); err != nil {
			t.Fatal(err)
		}
		summaries[spec.Prompt] = spec.ParentSummary
	}
	first, second := summaries["find it"], summaries["draft it"]
	if !strings.Contains(first, "before.txt") || strings.Contains(first, "between.txt") ||
		!strings.Contains(second, "between.txt") || !strings.Contains(second, "结果摘要：child done") {
		t.Fatalf("fork summaries did not follow tool order: first=%q second=%q", first, second)
	}
}

func TestParallelChildPauseRestoresCompletedSibling(t *testing.T) {
	engine, queue, workspace, model := childRunFixture(t, true)
	model.parallel = true
	first := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err := engine.Run(context.Background(), first); err != nil {
		t.Fatal(err)
	}
	beforeAnswer, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	pairedBefore := map[string]bool{}
	for _, entry := range beforeAnswer {
		if entry.Kind != "message" || entry.LoopName != "root" {
			continue
		}
		var message struct {
			Role       string `json:"role"`
			ToolCallID string `json:"tool_call_id"`
		}
		if json.Unmarshal(entry.Message, &message) == nil && message.Role == "tool" {
			pairedBefore[message.ToolCallID] = true
		}
	}
	if pairedBefore["agent-1"] || !pairedBefore["agent-2"] {
		t.Fatalf("completed sibling was not paired at pause: %v", pairedBefore)
	}
	persistChildAnswer(t, workspace, "question-1", "yes")
	second := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r2", Kind: "start"})
	if err := engine.Run(context.Background(), second); err != nil {
		t.Fatal(err)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	paired := map[string]bool{}
	for _, entry := range entries {
		if entry.Kind != "message" || entry.LoopName != "root" {
			continue
		}
		var message struct {
			Role       string `json:"role"`
			ToolCallID string `json:"tool_call_id"`
		}
		if json.Unmarshal(entry.Message, &message) == nil && message.Role == "tool" {
			paired[message.ToolCallID] = true
		}
	}
	if !paired["agent-1"] || !paired["agent-2"] {
		t.Fatalf("parallel parent calls not paired after resume: %v", paired)
	}
}

func TestParallelChildrenPauseAndAnswerInOrder(t *testing.T) {
	engine, queue, workspace, model := childRunFixture(t, false)
	model.parallel, model.pauseBoth = true, true
	ctx := context.Background()
	first := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err := engine.Run(ctx, first); err != nil {
		t.Fatal(err)
	}
	paused, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	var questions []struct{ loopName, callID string }
	for _, entry := range paused {
		if entry.Kind != "child_pause" {
			continue
		}
		var data childPause
		if json.Unmarshal(entry.Extra["data"], &data) == nil {
			questions = append(questions, struct{ loopName, callID string }{data.ChildLoopName, data.ChildPauseToolCallID})
		}
	}
	if len(questions) != 2 {
		t.Fatalf("pending questions: %v", questions)
	}
	ambiguous := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "ambiguous", Kind: "start",
		Input: &runner.ChatInput{Message: json.RawMessage(`"yes"`)}})
	if err := engine.Run(ctx, ambiguous); err != nil {
		t.Fatal(err)
	}
	unchanged, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range unchanged {
		if entry.Kind == "ask_user_answer" {
			t.Fatal("ambiguous input assigned to a sibling question")
		}
	}
	for i, runID := range []string{"r2", "r3"} {
		persistChildAnswer(t, workspace, questions[i].callID, "yes")
		claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: runID, Kind: "start"})
		if err := engine.Run(ctx, claim); err != nil {
			t.Fatal(err)
		}
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	answers, ended := 0, 0
	paired := map[string]bool{}
	for _, entry := range entries {
		switch entry.Kind {
		case "ask_user_answer":
			answers++
		case "loop_ended":
			ended++
		case "message":
			if entry.LoopName != "root" {
				continue
			}
			var message struct {
				Role       string `json:"role"`
				ToolCallID string `json:"tool_call_id"`
			}
			if json.Unmarshal(entry.Message, &message) == nil && message.Role == "tool" {
				paired[message.ToolCallID] = true
			}
		}
	}
	if answers != 2 || ended != 2 || !paired["agent-1"] || !paired["agent-2"] || model.parentCalls != 2 {
		t.Fatalf("answers=%d ended=%d paired=%v parentCalls=%d", answers, ended, paired, model.parentCalls)
	}
}

func TestChildPauseRestoresFromHistory(t *testing.T) {
	engine, queue, workspace, model := childRunFixture(t, true)
	server := &credentialCaptureServer{childServer: engine.Server.(childServer)}
	engine.Server = server
	first := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err := engine.Run(context.Background(), first); err != nil {
		t.Fatal(err)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	var pause, parentResult bool
	for _, entry := range entries {
		pause = pause || entry.Kind == "child_pause"
		parentResult = parentResult || entry.Kind == "message" && entry.LoopName == "root" && strings.Contains(string(entry.Message), `"tool_call_id":"agent-1"`)
	}
	if !pause || parentResult {
		t.Fatalf("pause=%v parentResult=%v", pause, parentResult)
	}
	pausedHistory, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	pausedTurns, err := projections.NewBuilder(projections.BuilderOptions{}).FromHistory(pausedHistory)
	if err != nil {
		t.Fatal(err)
	}
	waiting := map[string]bool{}
	for _, turn := range pausedTurns {
		for _, call := range turn.ToolCalls {
			if turn.LoopID == "root" && call.ID == "question-1" {
				t.Fatal("child question was also projected as a root question")
			}
			if call.Status == projections.ToolAwaitingAnswer {
				waiting[turn.LoopID] = true
			}
		}
	}
	if !waiting["root"] || len(waiting) != 2 {
		t.Fatalf("child pause missing from selected history: %v", waiting)
	}
	persistChildAnswer(t, workspace, "question-1", "yes")
	second := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r2", Kind: "start"})
	if err := engine.Run(context.Background(), second); err != nil {
		t.Fatal(err)
	}
	entries, err = sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	resumedHistory, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	resumedTurns, err := projections.NewBuilder(projections.BuilderOptions{}).FromHistory(resumedHistory)
	if err != nil {
		t.Fatal(err)
	}
	for _, turn := range resumedTurns {
		for _, call := range turn.ToolCalls {
			if call.Status == projections.ToolAwaitingAnswer {
				t.Fatalf("answered child remains paused: loop=%s call=%s", turn.LoopID, call.ID)
			}
		}
	}
	var answers, endings, parentResults int
	for _, entry := range entries {
		if entry.Kind == "ask_user_answer" {
			answers++
		}
		if entry.Kind == "loop_ended" {
			endings++
		}
		if entry.Kind == "message" && entry.LoopName == "root" && strings.Contains(string(entry.Message), `"tool_call_id":"agent-1"`) {
			parentResults++
		}
	}
	if answers != 1 || endings != 1 || parentResults != 1 || model.childCalls != 2 || model.parentCalls != 2 {
		t.Fatalf("answers=%d endings=%d parentResults=%d model=%+v", answers, endings, parentResults, model)
	}
	if len(server.models) < 3 || server.models[len(server.models)-1] != "test" {
		t.Fatalf("child resumed with a credential for another model: %v", server.models)
	}
	var timings []struct{ RunID, Status string }
	for _, entry := range entries {
		if entry.Kind != "run_timing" {
			continue
		}
		var data struct {
			RunID  string `json:"run_id"`
			Status string `json:"status"`
		}
		if json.Unmarshal(entry.Extra["data"], &data) == nil {
			timings = append(timings, struct{ RunID, Status string }{data.RunID, data.Status})
		}
	}
	if len(timings) != 2 || timings[0].RunID == "" || timings[0].RunID != timings[1].RunID ||
		timings[0].Status != "paused" || timings[1].Status != "completed" {
		t.Fatalf("resumed timing=%v", timings)
	}
}

func TestChildAnswerContinuationSkipsChatStartLikePython(t *testing.T) {
	engine, queue, workspace, model := childRunFixture(t, true)
	first := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err := engine.Run(context.Background(), first); err != nil {
		t.Fatal(err)
	}
	persistChildAnswer(t, workspace, "question-1", "yes")
	server := engine.Server.(childServer)
	server.spec.Message = json.RawMessage(`"start"`)
	engine.Server = wakeHookServer{server}
	hookTool := &wakeHookTool{}
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return hookTool, nil
	}
	before := model.childCalls
	model.pause = false
	second := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r2", Kind: "start", Input: &runner.ChatInput{StartReason: "ask-user-resume"}})
	if err := engine.Run(context.Background(), second); err != nil {
		t.Fatal(err)
	}
	if hookTool.calls != 0 {
		t.Fatalf("continuation ran ChatStart with %q", hookTool.message)
	}
	if model.childCalls <= before {
		t.Fatal("child was not resumed")
	}
	if model.parentCalls < 2 {
		t.Fatal("parent was not continued")
	}
}
