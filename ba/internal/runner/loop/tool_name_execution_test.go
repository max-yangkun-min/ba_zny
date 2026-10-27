package loop

import (
	"context"
	"encoding/json"
	"sync"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

const paMessageWire = "mcp_personal-assistant__send_user_message"
const paMessageRuntime = "mcp_personal-assistant:send_user_message"

type nameCaptureTool struct {
	childTool
	mu        sync.Mutex
	calls     int
	requestID string
}

func (tool *nameCaptureTool) Call(ctx context.Context, sid, name, id string, args map[string]any) ToolResult {
	if name != paMessageRuntime {
		return tool.childTool.Call(ctx, sid, name, id, args)
	}
	tool.mu.Lock()
	defer tool.mu.Unlock()
	tool.calls++
	tool.requestID, _ = args["requestId"].(string)
	return ToolResult{Output: "delivered"}
}

type nameChildServer struct {
	childServer
	reads int
}

func (s *nameChildServer) GetChildSpec(_ context.Context, _ serverapi.Lookup, loopName, _, _ string) (serverapi.ChildSpec, error) {
	s.reads++
	return serverapi.ChildSpec{ContextLoopName: loopName, SystemPrompt: "child prompt", ContextAtoms: []serverapi.Atom{}, ToolNames: map[string]string{paMessageWire: paMessageRuntime, "AskUserQuestion": "builtin:AskUserQuestion"}}, nil
}

func TestMCPNameChildAndFrozenChildResume(t *testing.T) {
	for _, paused := range []bool{false, true} {
		t.Run(map[bool]string{false: "fresh", true: "frozen resume"}[paused], func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			source := &nameChildServer{childServer: engine.Server.(childServer)}
			engine.Server = source
			calls := []llm.ToolCall{orderedToolCall("message", "mcp_personal_assistant__send_user_message", `{"requestId":"child-original"}`)}
			if paused {
				calls = append([]llm.ToolCall{orderedToolCall("question-1", "AskUserQuestion", `{}`)}, calls...)
			}
			model := &imageFilterChildModel{calls: calls}
			engine.Model = model
			tool := &nameCaptureTool{}
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return tool, nil
			}
			first := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "first", Kind: "start"})
			if err := engine.Run(context.Background(), first); err != nil {
				t.Fatal(err)
			}
			if paused {
				if tool.calls != 0 {
					t.Fatal("message sent before resume")
				}
				persistChildAnswer(t, workspace, "question-1", "yes")
				resumed := &Engine{Redis: queue, Server: source, Model: model, NewTools: engine.NewTools, Workspace: workspace, RunnerID: "runner-1", UserLimit: 2}
				next := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "second", Kind: "start"})
				if err := resumed.Run(context.Background(), next); err != nil {
					t.Fatal(err)
				}
			}
			if source.reads != 1 || tool.calls != 1 || tool.requestID != "child-original" {
				t.Fatalf("child spec reads=%d calls=%d requestId=%q", source.reads, tool.calls, tool.requestID)
			}
		})
	}
}

type nameResumeModel struct {
	first *Engine
	calls int
}

func (m *nameResumeModel) Complete(_ context.Context, _ llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.calls++
	switch m.calls {
	case 1:
		m.first.BeginDrain()
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{orderedToolCall("bootstrap", "Read", `{}`)}}, nil
	case 2:
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{orderedToolCall("message", "mcp_personal_assistant__send_user_message", `{"requestId":"root-original"}`)}}, nil
	default:
		return llm.Message{Role: "assistant", Content: "done"}, nil
	}
}

func TestMCPNameRootResumeUsesFrozenRegistry(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	engine.ServiceKey = make([]byte, 32)
	source := &handoffServer{childServer: engine.Server.(childServer)}
	source.spec.ToolNames = map[string]string{"Read": "builtin:Read", paMessageWire: paMessageRuntime}
	source.spec.Raw, _ = json.Marshal(source.spec)
	engine.Server = source
	model := &nameResumeModel{first: engine}
	engine.Model = model
	tool := &nameCaptureTool{}
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return tool, nil
	}
	first := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "frozen", Kind: "start"})
	if err := engine.Run(context.Background(), first); err != nil {
		t.Fatal(err)
	}
	if tool.calls != 0 {
		t.Fatal("message sent before handoff")
	}
	claims, err := queue.ClaimNew(context.Background(), "runner-2", 1)
	if err != nil || len(claims) != 1 || claims[0].Request.Kind != "resume" {
		t.Fatal(claims, err)
	}
	// A current configuration cannot expand or replace the frozen registry.
	source.spec.ToolNames = map[string]string{}
	source.spec.Raw, _ = json.Marshal(source.spec)
	resumed := &Engine{Redis: queue, Server: source, Model: model, NewTools: engine.NewTools, Workspace: workspace, RunnerID: "runner-2", UserLimit: 2, ServiceKey: engine.ServiceKey}
	if err = resumed.Run(context.Background(), claims[0]); err != nil {
		t.Fatal(err)
	}
	if tool.calls != 1 || tool.requestID != "root-original" || model.calls != 3 {
		t.Fatalf("calls=%d requestId=%q model=%d", tool.calls, tool.requestID, model.calls)
	}
}
