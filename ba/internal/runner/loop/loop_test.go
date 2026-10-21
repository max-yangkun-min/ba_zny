package loop

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/hooks"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/server"
	"github.com/redis/go-redis/v9"
)

type fakeServer struct {
	spec  serverapi.RunSpec
	atoms []serverapi.Atom
}

type flakyServer struct {
	fakeServer
	failed bool
}

type unavailableHooksServer struct {
	fakeServer
	calls int
}

func (s *unavailableHooksServer) GetHookConfigs(context.Context, serverapi.Lookup) ([]json.RawMessage, error) {
	s.calls++
	return nil, errors.New("hook service unavailable")
}

func (s *flakyServer) GetRunSpec(ctx context.Context, lookup serverapi.Lookup) (serverapi.RunSpec, error) {
	if !s.failed {
		s.failed = true
		return serverapi.RunSpec{}, &url.Error{Op: "Post", URL: "http://server", Err: errors.New("server unavailable")}
	}
	return s.fakeServer.GetRunSpec(ctx, lookup)
}

func (s fakeServer) GetRunSpec(context.Context, serverapi.Lookup) (serverapi.RunSpec, error) {
	return s.spec, nil
}
func (s fakeServer) GetExecutionBinding(context.Context, serverapi.Lookup) (serverapi.ExecutionBinding, error) {
	return serverapi.ExecutionBinding{SandboxAddress: s.spec.SandboxAddress, ContainerID: s.spec.ContainerID}, nil
}
func (s fakeServer) SnapshotSkillFiles(context.Context, serverapi.Lookup, *string) error { return nil }
func (s fakeServer) GetCredential(context.Context, serverapi.Lookup) (serverapi.Credential, error) {
	return serverapi.Credential{LLMAPIBase: "http://llm"}, nil
}
func (s fakeServer) ResolveToolEnv(context.Context, serverapi.Lookup) (map[string]string, error) {
	return map[string]string{}, nil
}
func (s fakeServer) RenderSystemSections(context.Context, serverapi.Lookup, serverapi.RunSpec) (string, error) {
	return "system", nil
}
func (s fakeServer) LoadContextAtoms(context.Context, serverapi.Lookup) ([]serverapi.Atom, error) {
	return s.atoms, nil
}
func (s fakeServer) CommitWorkspaceChange(context.Context, serverapi.Lookup, string) error {
	return nil
}
func (s fakeServer) GetHookConfigs(context.Context, serverapi.Lookup) ([]json.RawMessage, error) {
	return nil, nil
}

type fakeModel struct {
	calls         int
	firstMessages []any
}

func (m *fakeModel) Complete(_ context.Context, request llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.calls++
	if m.calls == 1 {
		m.firstMessages = request.Messages
		var call llm.ToolCall
		call.ID = "tool-1"
		call.Type = "function"
		call.Function.Name = "Bash"
		call.Function.Arguments = `{"command":"pwd"}`
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
	}
	return llm.Message{Role: "assistant", Content: "done"}, nil
}

type fakeTool struct{ calls int }

type progressTool struct {
	plan []byte
	mu   sync.Mutex
}

func (t *progressTool) PlanMutex() *sync.Mutex { return &t.mu }

func (t *progressTool) ReadPlan(context.Context) ([]byte, error)       { return t.plan, nil }
func (t *progressTool) WritePlan(_ context.Context, plan []byte) error { t.plan = plan; return nil }
func (t *progressTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	return ToolResult{Output: "changed", Metadata: map[string]any{"workspace_changed": true,
		"skill_origin": map[string]any{"tool_name": "Rows"}}}
}
func (t *progressTool) Close() error { return nil }

type progressModel struct{ chatCalls, reviewCalls int }

type delayedReviewModel struct {
	enteredOnce   sync.Once
	reviewEntered chan struct{}
	releaseReview chan struct{}
	nextChat      chan struct{}
	chatCalls     int
}

func (m *delayedReviewModel) Complete(ctx context.Context, request llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	if len(request.Tools) == 1 {
		m.enteredOnce.Do(func() { close(m.reviewEntered) })
		select {
		case <-m.releaseReview:
		case <-ctx.Done():
			return llm.Message{}, ctx.Err()
		}
		return llm.Message{}, nil
	}
	m.chatCalls++
	if m.chatCalls == 1 {
		var call llm.ToolCall
		call.ID, call.Type, call.Function.Name, call.Function.Arguments = "call-1", "function", "Bash", `{}`
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
	}
	<-m.reviewEntered
	close(m.nextChat)
	return llm.Message{Role: "assistant", Content: "done"}, nil
}

type blockingCompactionModel struct{ entered chan struct{} }

func (m *blockingCompactionModel) Complete(ctx context.Context, _ llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	close(m.entered)
	<-ctx.Done()
	return llm.Message{}, ctx.Err()
}

func (m *progressModel) Complete(_ context.Context, request llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	first, _ := request.Messages[0].(map[string]any)
	if strings.Contains(first["content"].(string), "plan 进度追踪器") {
		m.reviewCalls++
		var call llm.ToolCall
		call.ID, call.Type, call.Function.Name = "progress", "function", "update_plan_status"
		call.Function.Arguments = `{"updates":[{"id":"1","status":"done"}]}`
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
	}
	m.chatCalls++
	if m.chatCalls == 1 {
		var call llm.ToolCall
		call.ID, call.Type, call.Function.Name, call.Function.Arguments = "call-1", "function", "Bash", `{}`
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
	}
	return llm.Message{Role: "assistant", Content: "done"}, nil
}

type singleToolModel struct{ toolName string }

type pauseThenBashModel struct{}

func (pauseThenBashModel) Complete(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
	var ask, bash llm.ToolCall
	ask.ID, ask.Type, ask.Function.Name, ask.Function.Arguments = "ask", "function", "AskUserQuestion", `{}`
	bash.ID, bash.Type, bash.Function.Name, bash.Function.Arguments = "bash", "function", "Bash", `{"command":"unsafe"}`
	return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{ask, bash}}, nil
}

type pauseThenBashTool struct{ calls []string }

func (t *pauseThenBashTool) Call(_ context.Context, _, name, id string, _ map[string]any) ToolResult {
	t.calls = append(t.calls, name)
	if id == "ask" {
		return ToolResult{Output: "question", Pause: map[string]any{"name": "builtin:AskUserQuestion", "tool_call_id": id}}
	}
	return ToolResult{Output: "executed"}
}
func (*pauseThenBashTool) Close() error { return nil }

type overflowThenSummaryModel struct {
	chatCalls    int
	summaryCalls int
	retry        []any
}

func (m *overflowThenSummaryModel) Complete(_ context.Context, request llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	first, _ := request.Messages[0].(map[string]any)
	if strings.Contains(first["content"].(string), "上下文压缩助手") {
		m.summaryCalls++
		return llm.Message{Role: "assistant", Content: "## 用户目标\n继续工作"}, nil
	}
	m.chatCalls++
	if m.chatCalls == 1 {
		return llm.Message{}, llm.ErrContextLengthExceeded
	}
	m.retry = request.Messages
	return llm.Message{Role: "assistant", Content: "done"}, nil
}

func (m singleToolModel) Complete(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
	var call llm.ToolCall
	call.ID, call.Type, call.Function.Name, call.Function.Arguments = "call-1", "function", m.toolName, `{}`
	return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
}

type resultTool struct{ result ToolResult }

func (t resultTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	return t.result
}
func (t resultTool) Close() error { return nil }

type blockingModel struct{ entered chan struct{} }

type toolOnlyModel struct{}

type errorModel struct{}

func (errorModel) Complete(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
	return llm.Message{}, errors.New("provider failed")
}

func (toolOnlyModel) Complete(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
	var call llm.ToolCall
	call.ID, call.Type, call.Function.Name, call.Function.Arguments = "call-1", "function", "Bash", `{}`
	return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
}

type blockingTool struct {
	entered chan struct{}
	stopped *ToolResult
}

func (t *blockingTool) Call(ctx context.Context, _, _, _ string, _ map[string]any) ToolResult {
	close(t.entered)
	<-ctx.Done()
	if t.stopped != nil {
		return *t.stopped
	}
	return ToolResult{Output: ctx.Err().Error(), IsError: true}
}
func (*blockingTool) Close() error { return nil }

func (m *blockingModel) Complete(ctx context.Context, _ llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	close(m.entered)
	<-ctx.Done()
	return llm.Message{}, ctx.Err()
}

type unregisteredModel struct{ calls int }

type commitFailServer struct{ fakeServer }

func (commitFailServer) CommitWorkspaceChange(context.Context, serverapi.Lookup, string) error {
	return errors.New("commit failed")
}

type changeTool struct{}

func (changeTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	return ToolResult{Output: "changed", AppendRecords: []sessions.Entry{{Kind: "workspace_change", LoopName: "root", Extra: map[string]json.RawMessage{"data": json.RawMessage(`{"to":"/workspace/project"}`)}}}}
}
func (changeTool) Close() error { return nil }

func (m *unregisteredModel) Complete(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
	m.calls++
	if m.calls == 1 {
		var call llm.ToolCall
		call.ID, call.Type, call.Function.Name, call.Function.Arguments = "call-1", "function", "Bash", `{"command":"unsafe"}`
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
	}
	return llm.Message{Role: "assistant", Content: "done"}, nil
}

func (t *fakeTool) Call(_ context.Context, _, name, _ string, args map[string]any) ToolResult {
	t.calls++
	if name != "builtin:Bash" || args["command"] != "pwd" {
		return ToolResult{Output: "wrong tool", IsError: true}
	}
	return ToolResult{Output: "cwd"}
}
func (*fakeTool) Close() error { return nil }

func TestPlanProgressIsLoggedDuringRunAfterWorkspaceChange(t *testing.T) {
	ctx := context.Background()
	workspace := t.TempDir()
	for _, path := range []string{filepath.Join(workspace, "s1", ".blade", "history"), filepath.Join(workspace, "s1", "workspace")} {
		if err := os.MkdirAll(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	redisServer := miniredis.RunT(t)
	queue := runner.Redis{Client: redis.NewClient(&redis.Options{Addr: redisServer.Addr()})}
	defer queue.Client.Close()
	if err := queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	_, err := queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start",
		Input: &runner.ChatInput{Message: json.RawMessage(`"task"`)}})
	if err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	model := &progressModel{}
	tool := &progressTool{plan: []byte("steps:\n- id: '1'\n  status: pending\n")}
	engine := Engine{Redis: queue, Server: fakeServer{spec: serverapi.RunSpec{
		SessionID: "s1", UserID: "alice", Provider: serverapi.Provider{Model: "model"},
		Mode: "executing", PlanProgressProvider: serverapi.Provider{Model: "tracker"}, MaxTurns: 2,
		ToolNames: map[string]string{"Bash": "builtin:Bash"},
		Raw:       json.RawMessage(`{"session_id":"s1","user_id":"alice"}`),
	}}, Model: model, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return tool, nil
	}, Workspace: workspace, RunnerID: "runner-1", UserLimit: 1}
	if err := engine.Run(ctx, claims[0]); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	progress, end := -1, -1
	for index, entry := range history.Entries {
		if entry.Kind == "plan_status" {
			progress = index
		}
		if entry.Kind == "run_end" {
			end = index
		}
		if entry.Kind == "message" && strings.Contains(string(entry.Message), `"tool_call_id":"call-1"`) && !strings.Contains(string(entry.Message), `"_skill_origin":{"tool_name":"Rows"}`) {
			t.Fatalf("skill origin was not persisted for archival: %s", entry.Message)
		}
	}
	if model.reviewCalls != 2 || progress < 0 || end < 0 || progress >= end || !strings.Contains(string(tool.plan), "done") {
		t.Fatalf("plan progress was not logged during run: review=%d progress=%d end=%d plan=%s", model.reviewCalls, progress, end, tool.plan)
	}
}

func TestPlanReviewDoesNotBlockNextChatRequest(t *testing.T) {
	ctx := context.Background()
	workspace := t.TempDir()
	for _, path := range []string{filepath.Join(workspace, "s1", ".blade", "history"), filepath.Join(workspace, "s1", "workspace")} {
		if err := os.MkdirAll(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	redisServer := miniredis.RunT(t)
	queue := runner.Redis{Client: redis.NewClient(&redis.Options{Addr: redisServer.Addr()})}
	defer queue.Client.Close()
	if err := queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"}); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claim=%v err=%v", claims, err)
	}
	model := &delayedReviewModel{reviewEntered: make(chan struct{}), releaseReview: make(chan struct{}), nextChat: make(chan struct{})}
	tool := &progressTool{plan: []byte("steps:\n- id: '1'\n  status: pending\n")}
	engine := Engine{Redis: queue, Server: fakeServer{spec: serverapi.RunSpec{
		SessionID: "s1", UserID: "alice", Message: json.RawMessage(`"task"`),
		Provider: serverapi.Provider{Model: "main"}, PlanProgressProvider: serverapi.Provider{Model: "plan"}, Mode: "executing", MaxTurns: 2,
		ToolNames: map[string]string{"Bash": "builtin:Bash"}, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`),
	}}, Model: model, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return tool, nil
	}, Workspace: workspace, RunnerID: "runner", UserLimit: 1}
	done := make(chan error, 1)
	go func() { done <- engine.Run(ctx, claims[0]) }()
	select {
	case <-model.nextChat:
	case <-time.After(2 * time.Second):
		close(model.releaseReview)
		t.Fatal("chat waited for the plan review model")
	}
	close(model.releaseReview)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestPlanTextReviewMatchesPythonThreshold(t *testing.T) {
	if shouldReviewText(strings.Repeat("完成", 100)) || !shouldReviewText(strings.Repeat("完成", 101)) || shouldReviewText(strings.Repeat("完成", 101)+"？") {
		t.Fatal("text review must use more than 200 characters and skip questions")
	}
}

func TestRewindCancelsLiveCompactionBeforeTruncation(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	workspace := t.TempDir()
	for _, path := range []string{filepath.Join(workspace, "s1", ".blade", "history"), filepath.Join(workspace, "s1", "workspace")} {
		if err := os.MkdirAll(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	parent := ""
	for _, row := range []struct{ id, role string }{{"user-1", "user"}, {"assistant-1", "assistant"}, {"user-2", "user"}} {
		message, _ := json.Marshal(map[string]string{"role": row.role, "content": row.id})
		if _, err := writer.Append(ctx, sessions.Entry{Kind: "message", ID: row.id, ParentID: parent, LoopName: "root", Message: message}); err != nil {
			t.Fatal(err)
		}
		parent = row.id
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	redisServer := miniredis.RunT(t)
	queue := runner.Redis{Client: redis.NewClient(&redis.Options{Addr: redisServer.Addr()})}
	defer queue.Client.Close()
	if err := queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	_, err = queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "compact-run", Kind: "start",
		Input: &runner.ChatInput{StartReason: "manual-compaction", BranchTip: parent}})
	if err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	model := &blockingCompactionModel{entered: make(chan struct{})}
	engine := Engine{Redis: queue, Server: fakeServer{spec: serverapi.RunSpec{
		SessionID: "s1", UserID: "alice", BranchTip: parent, Provider: serverapi.Provider{Model: "model", ContextWindow: 128000},
		CompactionRatio: 0.75, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`),
	}}, Model: model, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return resultTool{}, nil
	}, Workspace: workspace, RunnerID: "runner-1", UserLimit: 1}
	done := make(chan error, 1)
	go func() { done <- engine.Run(ctx, claims[0]) }()
	select {
	case <-model.entered:
	case <-ctx.Done():
		t.Fatal("summary did not start")
	}
	if _, err := server.RewindRunnerSession(ctx, workspace, queue, "s1", "user-1"); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil || history.ActiveBranch != "user-1" {
		t.Fatalf("rewind history=%+v err=%v", history, err)
	}
}

func TestStopRunCancelsInflightLLMAndPairsStep(t *testing.T) {
	ctx := context.Background()
	redisServer, err := miniredis.Run()
	if err != nil {
		t.Fatal(err)
	}
	defer redisServer.Close()
	client := redis.NewClient(&redis.Options{Addr: redisServer.Addr()})
	defer client.Close()
	queue := runner.Redis{Client: client}
	if err := queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", RunID: "r1", UserID: "alice", Kind: "start",
		Input: &runner.ChatInput{Message: json.RawMessage(`"hello"`)}}); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	model := &blockingModel{entered: make(chan struct{})}
	engine := Engine{Redis: queue, Server: fakeServer{spec: serverapi.RunSpec{SessionID: "s1", UserID: "alice",
		Provider: serverapi.Provider{Model: "test"}, Message: json.RawMessage(`"hello"`), MaxTurns: 2,
		Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`)}}, Model: model,
		NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
			return &fakeTool{}, nil
		},
		Workspace: workspace, RunnerID: "runner-1", UserLimit: 1}
	done := make(chan error, 1)
	go func() { done <- engine.Run(ctx, claims[0]) }()
	select {
	case <-model.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("model did not start")
	}
	if _, err := queue.SendCommand(ctx, "s1", runner.Command{ID: "stop-1", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"r1"}`)}); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("StopRun did not cancel LLM")
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	counts := map[string]int{}
	for _, entry := range entries {
		counts[entry.Kind]++
	}
	if counts["step_start"] != 1 || counts["step_end"] != 1 || counts["run_end"] != 1 || counts["run_command"] != 1 {
		t.Fatalf("unpaired or missing stop records: %v", counts)
	}
	var status string
	_ = json.Unmarshal(entries[len(entries)-1].Extra["status"], &status)
	if status != "interrupted" {
		t.Fatalf("last run status=%s", status)
	}
}

func TestStopRunPairsInflightToolAsStopped(t *testing.T) {
	testStoppedToolHistory(t, false)
}

func TestStopRunPreservesConfirmedCodeModeAudit(t *testing.T) {
	testStoppedToolHistory(t, true)
}

func testStoppedToolHistory(t *testing.T, codeMode bool) {
	t.Helper()
	ctx := context.Background()
	redisServer, err := miniredis.Run()
	if err != nil {
		t.Fatal(err)
	}
	defer redisServer.Close()
	client := redis.NewClient(&redis.Options{Addr: redisServer.Addr()})
	defer client.Close()
	queue := runner.Redis{Client: client}
	if err := queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", RunID: "r1", UserID: "alice", Kind: "start",
		Input: &runner.ChatInput{Message: json.RawMessage(`"hello"`)}}); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	tool := &blockingTool{entered: make(chan struct{})}
	want := "已停止"
	if codeMode {
		want = `{"status":"interrupted","outputs":[{"saved":true}],"calls":[{"id":"1","tool":"platform:files/writeFile","status":"completed","audit":".blade/code-mode/stop/1.json"},{"id":"2","tool":"skill:example/wait","status":"interrupted","audit":".blade/code-mode/stop/2.json"}]}`
		var body any
		if err := json.Unmarshal([]byte(want), &body); err != nil {
			t.Fatal(err)
		}
		canonical, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		want = string(canonical)
		tool.stopped = &ToolResult{Output: want, IsError: true, Canceled: true, CompletedEvidence: []sessionmcp.Evidence{{ID: "saved", Title: "Policy", Text: "saved paragraph"}}}
	}
	engine := Engine{Redis: queue, Server: fakeServer{spec: serverapi.RunSpec{SessionID: "s1", UserID: "alice",
		Provider: serverapi.Provider{Model: "test"}, Message: json.RawMessage(`"hello"`), MaxTurns: 2,
		ToolNames: map[string]string{"Bash": "builtin:Bash"}, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`)}},
		Model: toolOnlyModel{}, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
			return tool, nil
		}, Workspace: workspace, RunnerID: "runner-1", UserLimit: 1}
	done := make(chan error, 1)
	go func() { done <- engine.Run(ctx, claims[0]) }()
	select {
	case <-tool.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("tool did not start")
	}
	if _, err := queue.SendCommand(ctx, "s1", runner.Command{ID: "stop-1", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"r1"}`)}); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("StopRun did not cancel tool")
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	var toolContent string
	counts := map[string]int{}
	for _, entry := range entries {
		counts[entry.Kind]++
		if entry.Kind == "message" {
			var message map[string]any
			_ = json.Unmarshal(entry.Message, &message)
			if message["role"] == "tool" {
				toolContent, _ = message["content"].(string)
				if codeMode {
					var saved []savedEvidence
					_ = json.Unmarshal(entry.Message, &struct {
						Evidence *[]savedEvidence `json:"_evidence"`
					}{&saved})
					if len(saved) != 1 || saved[0].ID != "saved" || !strings.Contains(message["_runtime_content"].(string), "[1] Policy") || message["_error"] != true {
						t.Fatalf("stopped program evidence lost: %s", entry.Message)
					}
				}
			}
		}
	}
	if toolContent != want || counts["step_start"] != 1 || counts["step_end"] != 1 || counts["run_end"] != 1 {
		t.Fatalf("stopped tool result=%q records=%v", toolContent, counts)
	}
}

func TestOrdinaryChatPersistsPairedSteps(t *testing.T) {
	ctx := context.Background()
	server, err := miniredis.Run()
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	client := redis.NewClient(&redis.Options{Addr: server.Addr()})
	defer client.Close()
	queue := runner.Redis{Client: client}
	if err := queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	root := filepath.Join(workspace, "s1", ".blade", "history")
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	_, err = writer.Append(ctx, sessions.Entry{Kind: "message", ID: "user-1", LoopName: "root", Message: json.RawMessage(`{"role":"user","content":"hi"}`)})
	if err != nil {
		t.Fatal(err)
	}
	_, err = writer.Append(ctx, sessions.Entry{Kind: "message", ID: "other-branch", ParentID: "user-1", LoopName: "root", Message: json.RawMessage(`{"role":"user","content":"other branch"}`)})
	if err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	request := runner.RunRequest{SessionID: "s1", RunID: "r1", UserID: "alice", Kind: "start", Input: &runner.ChatInput{
		Message: json.RawMessage(`"new request"`), DisplayMessage: json.RawMessage(`"shown request"`), ClientRequestID: "req-1", BranchTip: "user-1",
		TopicAssetRefs: json.RawMessage(`[{"topic_id":"topic","path":"report.md"}]`),
	}}
	if _, err := queue.SubmitRun(ctx, request); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claim=%v err=%v", claims, err)
	}
	raw := json.RawMessage(`{"session_id":"s1","user_id":"alice","model":"model","system_prompt":"system","max_turns":5}`)
	model := &fakeModel{}
	tool := &fakeTool{}
	engine := Engine{Redis: queue, Server: &flakyServer{fakeServer: fakeServer{
		spec:  serverapi.RunSpec{SessionID: "s1", UserID: "alice", Provider: serverapi.Provider{Model: "model"}, SystemPrompt: "system", MaxTurns: 5, BranchTip: "user-1", ToolNames: map[string]string{"Bash": "builtin:Bash"}, Raw: raw},
		atoms: []serverapi.Atom{{Name: "profile", Order: 10, Status: "present", Value: &serverapi.ContextValue{Content: "profile context", Source: map[string]any{"kind": "test", "form": "snapshot", "key": "profile", "version": 1}, Display: map[string]any{}}}},
	}}, Model: model, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return tool, nil
	}, Workspace: workspace, RunnerID: "runner-1", UserLimit: 1}
	var pending *PreclaimError
	if err := engine.Run(ctx, claims[0]); !errors.As(err, &pending) {
		t.Fatalf("preclaim failure should stay pending: %v", err)
	}
	if err := engine.Run(ctx, claims[0]); err != nil {
		t.Fatal(err)
	}
	if model.calls != 2 || tool.calls != 1 {
		t.Fatalf("model=%d tool=%d", model.calls, tool.calls)
	}
	if len(model.firstMessages) != 2 {
		t.Fatalf("model should see system and one merged user message: %#v", model.firstMessages)
	}
	last, _ := model.firstMessages[1].(map[string]any)
	wantContent := "hi\n\nRefresh reason: this context key is provided for the first time.\n" +
		"Current context snapshot. This snapshot supersedes earlier snapshots with the same context key.\n\n" +
		"profile context\n\nnew request"
	if last["role"] != "user" || last["content"] != wantContent {
		t.Fatalf("model lost ordered history, context, or input: %#v", last)
	}
	for _, item := range model.firstMessages {
		message, _ := item.(map[string]any)
		content, _ := message["content"].(string)
		if strings.Contains(content, "other branch") {
			t.Fatalf("model saw a sibling branch: %#v", model.firstMessages)
		}
	}
	entries, err := sessions.Read(filepath.Join(root, "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	counts := map[string]int{}
	for _, entry := range entries {
		counts[entry.Kind]++
	}
	if counts["step_start"] != 2 || counts["step_end"] != 2 || counts["run_end"] != 1 || counts["message"] != 6 || counts["context"] != 1 {
		t.Fatalf("records=%v", counts)
	}
	var userCount int
	for _, entry := range entries {
		var id string
		_ = json.Unmarshal(entry.Extra["client_request_id"], &id)
		if id == "req-1" {
			userCount++
			if !strings.Contains(string(entry.Message), `"topic_asset_refs":[{"topic_id":"topic","path":"report.md"}]`) {
				t.Fatalf("topic asset display identity lost: %s", entry.Message)
			}
			if !strings.Contains(string(entry.Message), `"_runtime_content":"new request"`) {
				t.Fatalf("runtime user input lost: %s", entry.Message)
			}
		}
	}
	if userCount != 1 {
		t.Fatalf("expected one new user input, got %d", userCount)
	}
}

func TestInteractivePauseAndHeadlessTerminalPersistOutcomes(t *testing.T) {
	for _, scenario := range []struct {
		name, toolName, runtimeName, status string
		headless                            bool
		result                              ToolResult
	}{
		{"question", "AskUserQuestion", "builtin:AskUserQuestion", "waiting_for_input", false,
			ToolResult{Output: `{"questions":[]}`, Pause: map[string]any{"name": "builtin:AskUserQuestion", "tool_call_id": "call-1"}}},
		{"plan confirmation", "ExitPlanMode", "builtin:ExitPlanMode", "waiting_for_input", false,
			ToolResult{Output: `{"status":"awaiting_confirmation","plan":"title: 计划"}`, Pause: map[string]any{"name": "builtin:ExitPlanMode", "arguments": map[string]any{}, "tool_call_id": "call-1"}}},
		{"headless", "submit_result", "headless:submit_result", "completed", true,
			ToolResult{Output: `{"status":"submitted"}`, Terminal: map[string]any{"result": "done", "description": "完成", "err_msg": ""}}},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			ctx := context.Background()
			server, err := miniredis.Run()
			if err != nil {
				t.Fatal(err)
			}
			defer server.Close()
			client := redis.NewClient(&redis.Options{Addr: server.Addr()})
			defer client.Close()
			queue := runner.Redis{Client: client}
			if err := queue.Init(ctx); err != nil {
				t.Fatal(err)
			}
			workspace := t.TempDir()
			for _, path := range []string{filepath.Join(workspace, "s1", ".blade", "history"), filepath.Join(workspace, "s1", "workspace")} {
				if err := os.MkdirAll(path, 0700); err != nil {
					t.Fatal(err)
				}
			}
			_, err = queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "run-1", Kind: "start"})
			if err != nil {
				t.Fatal(err)
			}
			claims, err := queue.ClaimNew(ctx, "runner-1", 1)
			if err != nil || len(claims) != 1 {
				t.Fatalf("claims=%v err=%v", claims, err)
			}
			engine := Engine{Redis: queue, Server: fakeServer{spec: serverapi.RunSpec{
				SessionID: "s1", UserID: "alice", Message: json.RawMessage(`"hello"`),
				Provider: serverapi.Provider{Model: "model"}, Headless: scenario.headless,
				ToolNames: map[string]string{scenario.toolName: scenario.runtimeName},
				Raw:       json.RawMessage(`{"session_id":"s1","user_id":"alice"}`), MaxTurns: 2,
			}}, Model: singleToolModel{toolName: scenario.toolName},
				NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
					return resultTool{scenario.result}, nil
				}, Workspace: workspace, RunnerID: "runner-1", UserLimit: 1}
			if err := engine.Run(ctx, claims[0]); err != nil {
				t.Fatal(err)
			}
			entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
			if err != nil {
				t.Fatal(err)
			}
			var starts, ends int
			var outcome sessions.Entry
			for _, entry := range entries {
				switch entry.Kind {
				case "step_start":
					starts++
				case "step_end":
					ends++
				case "run_end":
					outcome = entry
				}
			}
			var status string
			_ = json.Unmarshal(outcome.Extra["status"], &status)
			if starts != 1 || ends != 1 || status != scenario.status {
				t.Fatalf("paired steps=%d/%d run_end=%+v", starts, ends, outcome)
			}
			if scenario.headless {
				if !strings.Contains(string(outcome.Extra["structured_result"]), `"result":"done"`) {
					t.Fatalf("structured result=%s", outcome.Extra["structured_result"])
				}
			} else if !strings.Contains(string(outcome.Extra["pause_tool_data"]), `"tool_call_id":"call-1"`) {
				t.Fatalf("pause data=%s", outcome.Extra["pause_tool_data"])
			}
		})
	}
}

func TestPausePairsRemainingCallsWithoutExecutingThem(t *testing.T) {
	ctx := context.Background()
	redisServer := miniredis.RunT(t)
	queue := runner.Redis{Client: redis.NewClient(&redis.Options{Addr: redisServer.Addr()})}
	defer queue.Client.Close()
	if err := queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	for _, path := range []string{filepath.Join(workspace, "s1", ".blade", "history"), filepath.Join(workspace, "s1", "workspace")} {
		if err := os.MkdirAll(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"}); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claim=%v err=%v", claims, err)
	}
	tool := &pauseThenBashTool{}
	engine := Engine{Redis: queue, Server: fakeServer{spec: serverapi.RunSpec{
		SessionID: "s1", UserID: "alice", Message: json.RawMessage(`"hello"`),
		Provider: serverapi.Provider{Model: "model"}, MaxTurns: 1,
		ToolNames: map[string]string{"AskUserQuestion": "builtin:AskUserQuestion", "Bash": "builtin:Bash"},
		Raw:       json.RawMessage(`{"session_id":"s1","user_id":"alice"}`),
	}}, Model: pauseThenBashModel{}, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return tool, nil
	}, Workspace: workspace, RunnerID: "runner", UserLimit: 1}
	if err := engine.Run(ctx, claims[0]); err != nil {
		t.Fatal(err)
	}
	if len(tool.calls) != 1 || tool.calls[0] != "builtin:AskUserQuestion" {
		t.Fatalf("executed calls=%v", tool.calls)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	var paired bool
	for _, entry := range history.Entries {
		if entry.Kind == "message" && strings.Contains(string(entry.Message), `"tool_call_id":"bash"`) {
			paired = strings.Contains(string(entry.Message), "等待用户回答") && strings.Contains(string(entry.Message), `"_error":true`)
		}
	}
	if !paired {
		t.Fatal("suppressed Bash call has no paired error result")
	}
}

func TestHookConfigFailureLeavesPreparationPending(t *testing.T) {
	ctx := context.Background()
	redisServer := miniredis.RunT(t)
	queue := runner.Redis{Client: redis.NewClient(&redis.Options{Addr: redisServer.Addr()})}
	defer queue.Client.Close()
	if err := queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	for _, path := range []string{filepath.Join(workspace, "s1", ".blade", "history"), filepath.Join(workspace, "s1", "workspace")} {
		if err := os.MkdirAll(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"}); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claim=%v err=%v", claims, err)
	}
	server := &unavailableHooksServer{fakeServer: fakeServer{spec: serverapi.RunSpec{
		SessionID: "s1", UserID: "alice", Provider: serverapi.Provider{Model: "model"},
		Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`),
	}}}
	engine := Engine{Redis: queue, Server: server, Model: errorModel{}, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return resultTool{}, nil
	}, Workspace: workspace, RunnerID: "runner", UserLimit: 1}
	if err := engine.Run(ctx, claims[0]); err == nil || server.calls != 1 {
		t.Fatalf("hook failure was skipped: calls=%d err=%v", server.calls, err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range history.Entries {
		if entry.Kind == "run_start" || entry.Kind == "run_end" {
			t.Fatal("failed preparation took ownership")
		}
	}
	if queue.Client.XPending(ctx, "runs:pending", "runners").Val().Count != 1 {
		t.Fatal("failed preparation lost pending delivery")
	}

}

func TestHeadlessFailuresPersistStructuredResult(t *testing.T) {
	for _, scenario := range []struct {
		name, reason, detail string
		model                Model
	}{
		{"max turns", "max_turns", "未通过 submit_result", toolOnlyModel{}},
		{"runner error", "runner_error", "服务暂时不可用", errorModel{}},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			ctx := context.Background()
			redisServer := miniredis.RunT(t)
			queue := runner.Redis{Client: redis.NewClient(&redis.Options{Addr: redisServer.Addr()})}
			defer queue.Client.Close()
			if err := queue.Init(ctx); err != nil {
				t.Fatal(err)
			}
			workspace := t.TempDir()
			for _, path := range []string{filepath.Join(workspace, "s1", ".blade", "history"), filepath.Join(workspace, "s1", "workspace")} {
				if err := os.MkdirAll(path, 0700); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"}); err != nil {
				t.Fatal(err)
			}
			claims, err := queue.ClaimNew(ctx, "runner", 1)
			if err != nil || len(claims) != 1 {
				t.Fatalf("claim=%v err=%v", claims, err)
			}
			engine := Engine{Redis: queue, Server: fakeServer{spec: serverapi.RunSpec{
				SessionID: "s1", UserID: "alice", Message: json.RawMessage(`"hello"`),
				Provider: serverapi.Provider{Model: "model"}, Headless: true, MaxTurns: 1,
				ToolNames: map[string]string{"Bash": "builtin:Bash"}, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`),
			}}, Model: scenario.model, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return resultTool{ToolResult{Output: "done"}}, nil
			}, Workspace: workspace, RunnerID: "runner", UserLimit: 1}
			_ = engine.Run(ctx, claims[0])
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			var end sessions.Entry
			for _, entry := range history.Entries {
				if entry.Kind == "run_end" {
					end = entry
				}
			}
			var result map[string]any
			if json.Unmarshal(end.Extra["structured_result"], &result) != nil || !strings.Contains(string(end.Extra["finish_reason"]), scenario.reason) || !strings.Contains(string(end.Extra["status"]), "failed") || !strings.Contains(result["err_msg"].(string), scenario.detail) {
				t.Fatalf("headless outcome=%+v result=%v", end, result)
			}
		})
	}
}

func TestProviderOverflowCompactsAndRetriesWithinPairedStep(t *testing.T) {
	ctx := context.Background()
	server, err := miniredis.Run()
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	client := redis.NewClient(&redis.Options{Addr: server.Addr()})
	defer client.Close()
	queue := runner.Redis{Client: client}
	if err := queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	for _, path := range []string{filepath.Join(workspace, "s1", ".blade", "history"), filepath.Join(workspace, "s1", "workspace")} {
		if err := os.MkdirAll(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Append(ctx, sessions.Entry{Kind: "message", ID: "old-user", LoopName: "root",
		Message: json.RawMessage(`{"role":"user","content":"old task"}`)}); err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Append(ctx, sessions.Entry{Kind: "message", ID: "old-answer", ParentID: "old-user", LoopName: "root",
		Message: json.RawMessage(`{"role":"assistant","content":"old answer"}`)}); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	request := runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "run-1", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"new task"`)}}
	if _, err := queue.SubmitRun(ctx, request); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	model := &overflowThenSummaryModel{}
	engine := Engine{Redis: queue, Server: fakeServer{spec: serverapi.RunSpec{
		SessionID: "s1", UserID: "alice", Message: json.RawMessage(`"new task"`),
		Provider: serverapi.Provider{Model: "model", ContextWindow: 128000}, CompactionRatio: 0.75,
		Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`), MaxTurns: 2,
	}, atoms: []serverapi.Atom{{Name: "profile", Status: "present", Value: &serverapi.ContextValue{Content: "runtime profile", Source: map[string]any{"kind": "test", "form": "snapshot", "key": "profile", "version": 1}, Display: map[string]any{}}}}}, Model: model, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return resultTool{}, nil
	}, Workspace: workspace, RunnerID: "runner-1", UserLimit: 1}
	if err := engine.Run(ctx, claims[0]); err != nil {
		t.Fatal(err)
	}
	if model.chatCalls != 2 || model.summaryCalls != 1 {
		t.Fatalf("chat=%d summary=%d", model.chatCalls, model.summaryCalls)
	}
	retry, _ := json.Marshal(model.retry)
	if !strings.Contains(string(retry), "compaction-summary") || !strings.Contains(string(retry), "new task") || strings.Contains(string(retry), "old task") {
		t.Fatalf("retry context=%s", retry)
	}
	if summary, runtime, user := strings.Index(string(retry), "compaction-summary"), strings.Index(string(retry), "runtime profile"), strings.Index(string(retry), "new task"); summary < 0 || runtime <= summary || user <= runtime {
		t.Fatalf("retry order=%s", retry)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	counts := map[string]int{}
	for _, entry := range entries {
		counts[entry.Kind]++
	}
	if counts["step_start"] != 1 || counts["step_end"] != 1 || counts["compaction"] != 1 || counts["run_end"] != 1 {
		t.Fatalf("unpaired forced retry records=%v", counts)
	}
}

func TestModelImagesRejectCrossSessionAsset(t *testing.T) {
	message := map[string]any{"role": "user", "content": []any{map[string]any{
		"type": "image_url", "image_url": map[string]any{"url": "/api/sessions/other/media/" + strings.Repeat("a", 64)},
	}}}
	if _, err := prepareConversation("system", []any{message}, serverapi.Provider{SupportsVision: true}, "", t.TempDir(), "s1", map[string]string{}); err == nil {
		t.Fatal("runner accepted an image reference from another session")
	}
}

func TestReasoningReplayKeepsHistoryForLaterSteps(t *testing.T) {
	original := map[string]any{"role": "assistant", "content": "", "tool_calls": []any{map[string]any{"id": "call-1"}}, "_reasoning": "check first"}
	provider := serverapi.Provider{RequiresReasoningReplay: true, ReplayAssistantReasoningContent: true}
	for i := 0; i < 2; i++ {
		conversation, err := prepareConversation("system", []any{original}, provider, "", t.TempDir(), "s1", map[string]string{})
		if err != nil {
			t.Fatal(err)
		}
		prepared := conversation[1].(map[string]any)
		if prepared["reasoning_content"] != "check first" || prepared["_reasoning"] != nil || original["_reasoning"] != "check first" {
			t.Fatalf("step %d: prepared=%#v original=%#v", i, prepared, original)
		}
	}
	conversation, err := prepareConversation("system", []any{map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{"id": "call-2"}}}}, provider, "", t.TempDir(), "s1", map[string]string{})
	if err != nil {
		t.Fatal(err)
	}
	empty := conversation[1].(map[string]any)
	if value, ok := empty["reasoning_content"]; !ok || value != "" {
		t.Fatalf("tool-only assistant must replay empty reasoning: %#v", empty)
	}
}

func TestModelHistoryAppliesInlineArchiveReplacement(t *testing.T) {
	entries := []sessions.Entry{
		{Kind: "message", ID: "assistant-1", Message: json.RawMessage(`{"role":"assistant","content":"","tool_calls":[{"id":"call-1"}]}`)},
		{Kind: "message", ID: "tool-1", Message: json.RawMessage(`{"role":"tool","tool_call_id":"call-1","content":"large raw result"}`)},
		{Kind: "tool_result_archive", Extra: map[string]json.RawMessage{"data": json.RawMessage(`{"archived_tool_calls":[{"entry_id":"tool-1","replacement_content":"[已归档工具结果]"}]}`)}},
	}
	messages := modelHistory(entries)
	tool, _ := messages[1].(map[string]any)
	if tool["content"] != "[已归档工具结果]" {
		t.Fatalf("model saw unarchived content: %v", tool)
	}
}

func TestPermanentStartFailureIsRecordedAndAcknowledged(t *testing.T) {
	ctx := context.Background()
	server, err := miniredis.Run()
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	client := redis.NewClient(&redis.Options{Addr: server.Addr()})
	defer client.Close()
	queue := runner.Redis{Client: client}
	if err := queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	_, err = queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "run-1", Kind: "start"})
	if err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	if retryablePreclaim(&serverapi.StatusError{Code: 404}) || retryablePreclaim(&serverapi.StatusError{Code: 409}) || !retryablePreclaim(&serverapi.StatusError{Code: 503}) || !retryablePreclaim(runner.ErrUserLimit) {
		t.Fatal("incorrect startup retry classification")
	}
	if err := queue.FailClaim(ctx, workspace, claims[0], "invalid_request"); err != nil {
		t.Fatal(err)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 || entries[0].Kind != "run_start" || entries[1].Kind != "run_end" || string(entries[1].Extra["status"]) != `"failed"` {
		t.Fatalf("failure history=%#v", entries)
	}
	pending, err := client.XPending(ctx, "runs:pending", "runners").Result()
	if err != nil || pending.Count != 0 {
		t.Fatalf("pending=%#v err=%v", pending, err)
	}
}

func TestUnregisteredToolIsPairedWithoutDispatch(t *testing.T) {
	ctx := context.Background()
	server, err := miniredis.Run()
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	client := redis.NewClient(&redis.Options{Addr: server.Addr()})
	defer client.Close()
	queue := runner.Redis{Client: client}
	if err := queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	_, err = queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "run-1", Kind: "start"})
	if err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	model, tool := &unregisteredModel{}, &fakeTool{}
	engine := Engine{Redis: queue, Server: fakeServer{spec: serverapi.RunSpec{
		SessionID: "s1", UserID: "alice", Message: json.RawMessage(`"hello"`),
		Provider: serverapi.Provider{Model: "model"}, ToolNames: map[string]string{},
		Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`), MaxTurns: 3,
	}}, Model: model, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return tool, nil
	}, Workspace: workspace, RunnerID: "runner-1", UserLimit: 1}
	if err := engine.Run(ctx, claims[0]); err != nil {
		t.Fatal(err)
	}
	if tool.calls != 0 || model.calls != 2 {
		t.Fatalf("executed=%d llm=%d", tool.calls, model.calls)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	var found bool
	for _, entry := range entries {
		if entry.Kind != "message" || !strings.Contains(string(entry.Message), `not registered`) {
			continue
		}
		var message map[string]any
		if json.Unmarshal(entry.Message, &message) == nil && message["_error"] == true && message["tool_call_id"] == "call-1" && message["name"] == "Bash" && message["_duration_ms"] == nil {
			found = true
		}
	}
	if !found {
		t.Fatalf("missing paired registration error: %#v", entries)
	}
}

func TestWorkspaceCommitFailurePairsToolBeforeFailedEnd(t *testing.T) {
	ctx := context.Background()
	server, err := miniredis.Run()
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	client := redis.NewClient(&redis.Options{Addr: server.Addr()})
	defer client.Close()
	queue := runner.Redis{Client: client}
	if err := queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	_, err = queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "run-1", Kind: "start"})
	if err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	model := &unregisteredModel{}
	engine := Engine{Redis: queue, Server: commitFailServer{fakeServer{spec: serverapi.RunSpec{
		SessionID: "s1", UserID: "alice", Message: json.RawMessage(`"hello"`),
		Provider: serverapi.Provider{Model: "model"}, ToolNames: map[string]string{"Bash": "workspace:CD"},
		Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`), MaxTurns: 3,
	}}}, Model: model, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return changeTool{}, nil
	}, Workspace: workspace, RunnerID: "runner-1", UserLimit: 1}
	if err := engine.Run(ctx, claims[0]); err != nil {
		t.Fatal(err)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	var result, end int
	for i, entry := range entries {
		if entry.Kind == "run_end" && string(entry.Extra["status"]) == `"failed"` {
			end = i
		}
		if entry.Kind == "message" && strings.Contains(string(entry.Message), `"_error":true`) && strings.Contains(string(entry.Message), `"tool_call_id":"call-1"`) {
			result = i
		}
	}
	if model.calls != 1 || result == 0 || end <= result {
		t.Fatalf("unpaired commit failure: %#v", entries)
	}
}

type deniedCDTool struct{ applied bool }

func (*deniedCDTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	return ToolResult{Output: "changed", Metadata: map[string]any{"workspace_change": map[string]any{"to": "/new"}},
		AppendRecords: []sessions.Entry{{Kind: "workspace_change"}}}
}
func (*deniedCDTool) Close() error { return nil }
func (*deniedCDTool) ExecuteHook(_ context.Context, _ string, _ string, _ time.Duration) (int, string, error) {
	return 2, "denied", nil
}
func (t *deniedCDTool) ApplyCommitted(ToolResult) { t.applied = true }

func TestPostHookDeniedCDHasNoCommittedEffect(t *testing.T) {
	tool := &deniedCDTool{}
	runner := hooks.New([]json.RawMessage{json.RawMessage(`{"hooks":{"PostToolUse":[{"matcher":"^workspace:CD$","hooks":[{"command":"deny"}]}]}}`)}, tool)
	result, _ := callTool(context.Background(), tool, runner, "s1", "root", "workspace:CD", "call-1", nil)
	if !result.IsError || result.Output != "denied" || len(result.AppendRecords) != 0 || result.Metadata != nil || tool.applied {
		t.Fatalf("denied CD retained effects: %+v applied=%v", result, tool.applied)
	}
}

type imageFilterTool struct{}

func (imageFilterTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	return ToolResult{Output: "filtered", AppendRecords: []sessions.Entry{{Kind: "model_image_filter", EntryIDs: []string{"child-1"}}}}
}
func (imageFilterTool) Close() error { return nil }

// Detached annotations from tools must not join the branch chain, otherwise
// history lists them twice while the live stream publishes them once.
func TestToolDetachedAnnotationDoesNotAdvanceBranch(t *testing.T) {
	ctx := context.Background()
	server := miniredis.RunT(t)
	queue := runner.Redis{Client: redis.NewClient(&redis.Options{Addr: server.Addr()})}
	defer queue.Client.Close()
	if err := queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	for _, path := range []string{filepath.Join(workspace, "s1", ".blade", "history"), filepath.Join(workspace, "s1", "workspace")} {
		if err := os.MkdirAll(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "run-1", Kind: "start"}); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	engine := Engine{Redis: queue, Server: fakeServer{spec: serverapi.RunSpec{
		SessionID: "s1", UserID: "alice", Message: json.RawMessage(`"hello"`),
		Provider: serverapi.Provider{Model: "model"}, ToolNames: map[string]string{"Bash": "platform:Filter"},
		Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`), MaxTurns: 3,
	}}, Model: &unregisteredModel{}, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return imageFilterTool{}, nil
	}, Workspace: workspace, RunnerID: "runner-1", UserLimit: 1}
	if err := engine.Run(ctx, claims[0]); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	filters := 0
	for _, entry := range history.ActiveBranchEntries() {
		if entry.Kind == "model_image_filter" {
			filters++
		}
	}
	if filters != 1 {
		t.Fatalf("filter listed %d times: %#v", filters, history.Entries)
	}
}

type doneModel struct{}

func (doneModel) Complete(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
	return llm.Message{Role: "assistant", Content: "done"}, nil
}

// GetRunSpec reads the tip before StartClaim drains queued writes. Without an
// explicit tip from the caller, new records must follow the drained tip.
func TestRunWithoutInputUsesDrainedBranchTip(t *testing.T) {
	ctx := context.Background()
	server := miniredis.RunT(t)
	queue := runner.Redis{Client: redis.NewClient(&redis.Options{Addr: server.Addr()})}
	defer queue.Client.Close()
	if err := queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	for _, path := range []string{filepath.Join(workspace, "s1", ".blade", "history"), filepath.Join(workspace, "s1", "workspace")} {
		if err := os.MkdirAll(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Append(ctx, sessions.Entry{ID: "m1", Kind: "message", Message: json.RawMessage(`{"role":"user","content":"old"}`)}); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	tip := "m1"
	payload, _ := json.Marshal(runner.HistoryWrite{BranchTip: &tip, Record: sessions.Entry{ID: "m2", Kind: "message",
		Message: json.RawMessage(`{"role":"assistant","content":"queued"}`)}})
	if _, err := queue.SendCommand(ctx, "s1", runner.Command{ID: "cmd-1", Kind: "AppendRecord", Payload: payload}); err != nil {
		t.Fatal(err)
	}
	if _, err := queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "run-1", Kind: "start"}); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	engine := Engine{Redis: queue, Server: fakeServer{spec: serverapi.RunSpec{
		SessionID: "s1", UserID: "alice", Message: json.RawMessage(`"hello"`), BranchTip: "m1",
		Provider: serverapi.Provider{Model: "model"}, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`), MaxTurns: 2,
	}}, Model: doneModel{}, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return changeTool{}, nil
	}, Workspace: workspace, RunnerID: "runner-1", UserLimit: 1}
	if err := engine.Run(ctx, claims[0]); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range history.Entries {
		if entry.Kind == "message" && strings.Contains(string(entry.Message), `"done"`) {
			if entry.ParentID != "m2" {
				t.Fatalf("new record parent=%q, want m2", entry.ParentID)
			}
			return
		}
	}
	t.Fatal("missing new assistant record")
}
