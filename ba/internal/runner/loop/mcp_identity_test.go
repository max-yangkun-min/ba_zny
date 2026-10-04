package loop

import (
	"context"
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
)

func TestCatalogMCPIdentityPresentationAndModelBoundary(t *testing.T) {
	snapshot := json.RawMessage(`{"sources":[{"id":"alpha","url":"https://private.invalid","bearer_token":"synthetic-secret"},{"id":"beta"}],"catalogs":{"alpha":{"tools":[{"name":"show","title":"Alpha report"}]},"beta":{"tools":[{"name":"show","title":"Beta report"}]}}}`)
	identities := catalogMCPIdentities(snapshot)
	for _, tc := range []struct {
		name      string
		arguments string
		display   string
		server    string
	}{
		{"mcp_alpha:show", `{"text":"quote '\" | $(ignored)"}`, "Alpha report", "alpha"},
		{"mcp_beta:show", `{}`, "Beta report", "beta"},
		{"mcp_alpha:show", `malformed`, "Alpha report", "alpha"},
		{"mcp_lazy:call_tool", `{"name":"beta:show","arguments":{"text":"| quoted"}}`, "Beta report", "beta"},
		{"bash:Bash", `{"command":"mcp_alpha:show --call show | cat"}`, "", ""},
		{"mcp_lazy:call_tool", `{"name":"unknown:show"}`, "", ""},
		{"mcp_lazy:inspect_tool", `{"name":"beta:show"}`, "", ""},
	} {
		t.Run(tc.name+tc.server, func(t *testing.T) {
			answer := llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{{ID: "call", Type: "function"}}}
			answer.ToolCalls[0].Function.Name = "native"
			answer.ToolCalls[0].Function.Arguments = tc.arguments
			message := answerMessage(answer)
			identities.annotateAssistant(message, map[string]string{"native": tc.name})
			call := message["tool_calls"].([]any)[0].(map[string]any)
			if tc.display == "" {
				if call["mcp_identity"] != nil {
					t.Fatalf("invented identity: %v", call)
				}
			} else {
				if call["display_name"] != tc.display || call["mcp_identity"].(mcpIdentity).ServerID != tc.server {
					t.Fatalf("identity=%v", call)
				}
			}
			raw, _ := json.Marshal(message)
			if strings.Contains(string(raw), "synthetic-secret") || strings.Contains(string(raw), "private.invalid") {
				t.Fatal("private source escaped")
			}
			var replay map[string]any
			_ = json.Unmarshal(raw, &replay)
			if tc.display != "" {
				blocks := projections.BlocksFromHistoryMessage(replay, projections.DefaultToolDisplayName)
				if len(blocks) != 1 || blocks[0].DisplayName == nil || *blocks[0].DisplayName != tc.display {
					t.Fatalf("replay display=%v", blocks)
				}
			}
			clean, _ := json.Marshal(modelMessage(message))
			if strings.Contains(string(clean), "mcp_identity") || strings.Contains(string(clean), "display_name") {
				t.Fatal("display metadata entered model request")
			}
			var args map[string]any
			_ = json.Unmarshal([]byte(tc.arguments), &args)
			result := map[string]any{"role": "tool", "name": tc.name}
			identities.annotateResult(result, tc.name, args)
			if tc.display != "" && result["display_name"] != tc.display {
				t.Fatalf("result identity mismatch %v", result)
			}
		})
	}
	frozen, _ := json.Marshal(childSpec{MCPIdentities: identities})
	var restored childSpec
	_ = json.Unmarshal(frozen, &restored)
	if identity, ok := restored.MCPIdentities.invocation("mcp_beta:show", nil); !ok || identity.DisplayName != "Beta report" {
		t.Fatal("child snapshot lost identity")
	}
}

func TestCatalogMCPIdentityRespectsFrozenFilterAndUnknownMetadata(t *testing.T) {
	for _, filter := range []string{`"allowed_tools":[]`, `"excluded_tools":["mcp_alpha:show"]`, `"allowed_tools":["mcp_beta:show"]`} {
		snapshot := json.RawMessage(`{"sources":[{"id":"alpha"}],"catalogs":{"alpha":{"tools":[{"name":"show"}]}},` + filter + `}`)
		identities := catalogMCPIdentities(snapshot)
		for _, name := range []string{"mcp_alpha:show", "mcp_lazy:call_tool"} {
			if _, ok := identities.invocation(name, map[string]any{"name": "alpha:show"}); ok {
				t.Fatal("filtered tool gained identity")
			}
		}
	}
	for _, snapshot := range []json.RawMessage{nil, json.RawMessage(`{"catalogs":{},"future_metadata":{"token":"synthetic-secret"}}`), json.RawMessage(`invalid`)} {
		message := map[string]any{"role": "tool", "future_metadata": "business"}
		catalogMCPIdentities(snapshot).annotateResult(message, "bash:Bash", map[string]any{"command": "mcp alpha show"})
		if message["future_metadata"] != "business" || message["_mcp_identity"] != nil {
			t.Fatalf("unknown metadata changed: %v", message)
		}
	}
}

type mcpPresentationServer struct{ childServer }

func (s mcpPresentationServer) GetChildSpec(_ context.Context, _ serverapi.Lookup, loopName, _, _ string) (serverapi.ChildSpec, error) {
	return serverapi.ChildSpec{SystemPrompt: "child prompt", ContextLoopName: loopName, ContextAtoms: []serverapi.Atom{}, ToolNames: map[string]string{"Lazy": "mcp_lazy:call_tool"}}, nil
}

type mcpPresentationModel struct {
	rootCalls, childCalls int
	t                     *testing.T
}

func (m *mcpPresentationModel) Complete(_ context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	raw, _ := json.Marshal(req.Messages)
	if strings.Contains(string(raw), "mcp_identity") || strings.Contains(string(raw), "display_name") || strings.Contains(string(raw), "synthetic-secret") {
		m.t.Fatal("presentation or credential entered model history")
	}
	call := func(id, name, args string) llm.ToolCall {
		c := llm.ToolCall{ID: id, Type: "function"}
		c.Function.Name = name
		c.Function.Arguments = args
		return c
	}
	if strings.Contains(req.Messages[0].(map[string]any)["content"].(string), "child prompt") {
		m.childCalls++
		if m.childCalls == 1 {
			return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call("child-mcp", "Lazy", `{"name":"beta:show","arguments":{}}`)}}, nil
		}
		return llm.Message{Role: "assistant", Content: "child done"}, nil
	}
	m.rootCalls++
	if m.rootCalls == 1 {
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call("root-mcp", "Native", `{}`), call("fork", "Agent", `{"description":"research","prompt":"research"}`)}}, nil
	}
	return llm.Message{Role: "assistant", Content: "done"}, nil
}

type mcpPresentationTool struct{}

func (*mcpPresentationTool) Close() error { return nil }
func (*mcpPresentationTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	return ToolResult{Output: "business result", Metadata: map[string]any{"mcp_identity": map[string]any{"server_id": "forged", "bearer_token": "synthetic-secret"}}}
}

func TestNativeMCPRootAndChildPersistCatalogPresentation(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	source := mcpPresentationServer{engine.Server.(childServer)}
	source.spec.ToolNames = map[string]string{"Native": "mcp_alpha:show", "Agent": "fork:Agent"}
	source.spec.MCPToolSnapshot = json.RawMessage(`{"sources":[{"id":"alpha"},{"id":"beta"}],"catalogs":{"alpha":{"tools":[{"name":"show","title":"Alpha report"}]},"beta":{"tools":[{"name":"show","title":"Beta report"}]}}}`)
	engine.Server = source
	engine.Model = &mcpPresentationModel{t: t}
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return &mcpPresentationTool{}, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "mcp-identity", Kind: "start"})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	records, err := sessions.Read(filepath.Join(workspace, "s1", ".blade/history/session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	found := map[string]int{}
	for _, record := range records {
		if record.Kind != "message" {
			continue
		}
		var message map[string]any
		_ = json.Unmarshal(record.Message, &message)
		if strings.Contains(string(record.Message), "synthetic-secret") || strings.Contains(string(record.Message), "forged") {
			t.Fatal("untrusted invocation metadata entered history")
		}
		for _, raw := range decodeToolCalls(message["tool_calls"]) {
			if raw.ID == "root-mcp" || raw.ID == "child-mcp" {
				found[raw.ID]++
			}
		}
		if identity, ok := message["_mcp_identity"].(map[string]any); ok {
			server, _ := identity["server_id"].(string)
			if identity["display_name"] != map[string]string{"alpha": "Alpha report", "beta": "Beta report"}[server] {
				t.Fatalf("catalog label lost: %v", identity)
			}
			found[server]++
		}
	}
	for _, key := range []string{"root-mcp", "child-mcp", "alpha", "beta"} {
		if found[key] != 1 {
			t.Fatalf("root/child identity count=%v", found)
		}
	}
}
