package loop

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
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
	last, _ := model.firstMessages[len(model.firstMessages)-1].(map[string]any)
	if last["role"] != "user" || last["content"] != "new request" {
		t.Fatalf("model did not see this run's input: %#v", last)
	}
	for _, item := range model.firstMessages {
		message, _ := item.(map[string]any)
		if message["content"] == "other branch" {
			t.Fatalf("model saw a sibling branch: %#v", model.firstMessages)
		}
	}
	contextMessage, _ := model.firstMessages[len(model.firstMessages)-2].(map[string]any)
	if contextMessage["role"] != "user" || !strings.Contains(contextMessage["content"].(string), "profile context") {
		t.Fatalf("model did not see context before input: %#v", contextMessage)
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
			if !strings.Contains(string(entry.Message), `"_runtime_content":"new request"`) {
				t.Fatalf("runtime user input lost: %s", entry.Message)
			}
		}
	}
	if userCount != 1 {
		t.Fatalf("expected one new user input, got %d", userCount)
	}
}

func TestModelImagesRejectCrossSessionAsset(t *testing.T) {
	message := map[string]any{"role": "tool", "content": []any{map[string]any{
		"type": "image_url", "image_url": map[string]any{"url": "/api/sessions/other/media/" + strings.Repeat("a", 64)},
	}}}
	if _, err := prepareModelImages(message, t.TempDir(), "s1", map[string]string{}); err == nil {
		t.Fatal("runner accepted an image reference from another session")
	}
}

func TestReasoningReplayKeepsHistoryForLaterSteps(t *testing.T) {
	original := map[string]any{"role": "assistant", "content": "", "tool_calls": []any{map[string]any{"id": "call-1"}}, "_reasoning": "check first"}
	provider := serverapi.Provider{RequiresReasoningReplay: true, ReplayAssistantReasoningContent: true}
	for i := 0; i < 2; i++ {
		prepared := replayReasoning(original, provider)
		if prepared["reasoning_content"] != "check first" || prepared["_reasoning"] != nil || original["_reasoning"] != "check first" {
			t.Fatalf("step %d: prepared=%#v original=%#v", i, prepared, original)
		}
	}
	empty := replayReasoning(map[string]any{"role": "assistant", "tool_calls": []any{"call-2"}}, provider)
	if value, ok := empty["reasoning_content"]; !ok || value != "" {
		t.Fatalf("tool-only assistant must replay empty reasoning: %#v", empty)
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
