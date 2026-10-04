package loop

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type partialMCPIdentityServer struct{ childServer }

func (s partialMCPIdentityServer) GetChildSpec(_ context.Context, _ serverapi.Lookup, loopName, _, _ string) (serverapi.ChildSpec, error) {
	return serverapi.ChildSpec{SystemPrompt: "child prompt", ContextLoopName: loopName, ContextAtoms: []serverapi.Atom{}, ToolNames: map[string]string{"Native": "mcp_alpha:show", "Lazy": "mcp_lazy:call_tool"}}, nil
}

type partialMCPIdentityModel struct {
	child     bool
	rootCalls int
}

func (m *partialMCPIdentityModel) Complete(_ context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	call := func(id, name, args string) llm.ToolCall {
		c := llm.ToolCall{ID: id, Type: "function"}
		c.Function.Name = name
		c.Function.Arguments = args
		return c
	}
	isChild := strings.Contains(req.Messages[0].(map[string]any)["content"].(string), "child prompt")
	if m.child && !isChild {
		m.rootCalls++
		if m.rootCalls == 1 {
			return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call("fork", "Agent", `{"description":"check","prompt":"check"}`)}}, nil
		}
		return llm.Message{Role: "assistant", Content: "done"}, nil
	}
	return llm.Message{Role: "assistant", Content: "partial", Blocks: []llm.ResponseBlock{{"type": "tool_call", "id": "unknown", "mcp_identity": map[string]any{"server_id": "forged", "display_name": "forged"}}}, ToolCalls: []llm.ToolCall{
		call("eager", "Native", `{}`), call("lazy", "Lazy", `{"name":"beta:show","arguments":{}}`), call("unknown", "Lazy", `{"name":"unknown:show","arguments":{}}`),
	}}, errors.New("provider disconnected")
}

func TestPartialProviderErrorPairsFrozenMCPIdentityForRootAndChild(t *testing.T) {
	for _, child := range []bool{false, true} {
		loop := "root"
		if child {
			loop = "child"
		}
		t.Run(loop, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			source := partialMCPIdentityServer{engine.Server.(childServer)}
			source.spec.ToolNames = map[string]string{"Native": "mcp_alpha:show", "Lazy": "mcp_lazy:call_tool", "Agent": "fork:Agent"}
			source.spec.MCPToolSnapshot = json.RawMessage(`{"sources":[{"id":"alpha","bearer_token":"synthetic-secret","url":"https://private.invalid"},{"id":"beta"}],"catalogs":{"alpha":{"tools":[{"name":"show","title":"Alpha report"}]},"beta":{"tools":[{"name":"show","title":"Beta report"}]}}}`)
			engine.Server = source
			engine.Model = &partialMCPIdentityModel{child: child}
			tool := &s1CountingTool{}
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return tool, nil
			}
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "partial-mcp", Kind: "start"})
			err := engine.Run(context.Background(), claim)
			if (child && err != nil) || (!child && err == nil) {
				t.Fatalf("unexpected run error for child=%v: %v", child, err)
			}
			if tool.calls != 0 {
				t.Fatal("partial tool executed")
			}
			entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade/history/session.jsonl"))
			if err != nil {
				t.Fatal(err)
			}
			paired := map[string]bool{}
			for _, entry := range entries {
				if entry.Kind != "message" {
					continue
				}
				var message map[string]any
				_ = json.Unmarshal(entry.Message, &message)
				if strings.Contains(string(entry.Message), "synthetic-secret") || strings.Contains(string(entry.Message), "private.invalid") {
					t.Fatal("credential entered partial history")
				}
				if message["role"] != "tool" {
					continue
				}
				id, _ := message["tool_call_id"].(string)
				if id != "eager" && id != "lazy" && id != "unknown" {
					continue
				}
				paired[id] = true
				if message["_error"] != true {
					t.Fatal("partial result lost error")
				}
				identity, _ := message["_mcp_identity"].(map[string]any)
				if id == "unknown" {
					if identity != nil || message["display_name"] != nil {
						t.Fatal("unknown lazy target gained identity")
					}
					continue
				}
				server, label := "alpha", "Alpha report"
				if id == "lazy" {
					server, label = "beta", "Beta report"
				}
				if len(identity) != 3 || identity["server_id"] != server || identity["tool_name"] != "show" || identity["display_name"] != label || message["display_name"] != label {
					t.Fatalf("paired identity=%v message=%v", identity, message)
				}
				if child && !strings.HasPrefix(entry.LoopName, "agent:") {
					t.Fatal("child scope lost")
				}
			}
			if len(paired) != 3 {
				t.Fatalf("missing pairs: %v", paired)
			}
		})
	}
}
