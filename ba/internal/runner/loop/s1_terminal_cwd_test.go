package loop

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type terminalCWDModel struct {
	phase string
	calls int
}

func (m *terminalCWDModel) Complete(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
	m.calls++
	if m.calls == 1 {
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{orderedToolCall("cd", "CD", `{"path":"/final/project"}`)}}, nil
	}
	if m.phase == "failed" {
		return llm.Message{}, errors.New("provider stopped")
	}
	if m.phase == "paused" {
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{orderedToolCall("ask", "AskUserQuestion", `{}`)}}, nil
	}
	return llm.Message{Role: "assistant", Content: "done"}, nil
}

type terminalCWDTool struct {
	state     *CWDState
	committed *bool
	t         *testing.T
}

func (t terminalCWDTool) Close() error { return nil }
func (t terminalCWDTool) Call(_ context.Context, _, name, _ string, _ map[string]any) ToolResult {
	if name == "builtin:AskUserQuestion" {
		return ToolResult{Pause: map[string]any{"name": "AskUserQuestion", "tool_call_id": "ask"}}
	}
	return ToolResult{Output: "changed", Metadata: map[string]any{"workspace_change": map[string]any{"to": "/final/project"}}, AppendRecords: []sessions.Entry{{Kind: "workspace_change", Extra: map[string]json.RawMessage{"data": json.RawMessage(`{"from":"/initial","to":"/final/project"}`)}}}}
}
func (t terminalCWDTool) ApplyCommitted(ToolResult) {
	if !*t.committed {
		t.t.Fatal("CWD changed before authority committed")
	}
	t.state.Set("/final/project")
}

type terminalCWDServer struct {
	childServer
	committed bool
}

func (s *terminalCWDServer) CommitWorkspaceChange(context.Context, serverapi.Lookup, string) error {
	s.committed = true
	return nil
}

func TestTerminalWorkspaceCWDFollowsCommittedToolState(t *testing.T) {
	for _, phase := range []string{"completed", "failed", "paused"} {
		t.Run(phase, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			service := &terminalCWDServer{childServer: engine.Server.(childServer)}
			service.spec.CWD = "/initial"
			service.spec.ToolNames = map[string]string{"CD": "workspace:CD", "AskUserQuestion": "builtin:AskUserQuestion"}
			engine.Server = service
			engine.Model = &terminalCWDModel{phase: phase}
			engine.NewTools = func(ctx context.Context, _ serverapi.RunSpec, _ serverapi.Credential, _ map[string]string) (Tool, error) {
				return terminalCWDTool{CWDStateFromContext(ctx), &service.committed, t}, nil
			}
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: phase, Kind: "start"})
			err := engine.Run(context.Background(), claim)
			if phase == "failed" && err == nil {
				t.Fatal("failure hidden")
			}
			if phase != "failed" && err != nil {
				t.Fatal(err)
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			found := false
			for _, entry := range history.Entries {
				if entry.Kind == "run_end" {
					found = true
					var cwd string
					_ = json.Unmarshal(entry.Extra["workspace_cwd"], &cwd)
					if cwd != "/final/project" {
						t.Fatalf("terminal used initial/global cwd: %q", cwd)
					}
				}
			}
			if !found || !service.committed {
				t.Fatal("run missed committed CD or terminal")
			}
		})
	}
}
func TestTerminalWorkspaceCWDKeepsExplicitEmptyValue(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	engine.Model = doneModel{}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "empty-cwd", Kind: "start"})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	history, _ := sessions.ReadRootHistoryAt(workspace, "s1")
	for _, entry := range history.Entries {
		if entry.Kind == "run_end" {
			if string(entry.Extra["workspace_cwd"]) != `""` {
				t.Fatalf("explicit empty cwd lost: %v", entry.Extra)
			}
			return
		}
	}
	t.Fatal("missing terminal")
}
