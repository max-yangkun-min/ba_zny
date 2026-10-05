package loop

import (
	"context"
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
)

type mcpPresentationServer struct{ childServer }

func (s mcpPresentationServer) GetChildSpec(_ context.Context, _ serverapi.Lookup, loopName, _, _ string) (serverapi.ChildSpec, error) {
	return serverapi.ChildSpec{SystemPrompt: "child prompt", ContextLoopName: loopName, ContextAtoms: []serverapi.Atom{}, ToolNames: map[string]string{"Plugin": "plugin:run"}}, nil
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
			return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call("child-mcp", "Plugin", `{"source":"beta","tool":"show","arguments":{}}`)}}, nil
		}
		return llm.Message{Role: "assistant", Content: "child done"}, nil
	}
	m.rootCalls++
	if m.rootCalls == 1 {
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call("root-mcp", "Plugin", `{"source":"alpha","tool":"show","arguments":{}}`), call("fork", "Agent", `{"description":"research","prompt":"research"}`)}}, nil
	}
	return llm.Message{Role: "assistant", Content: "done"}, nil
}

type mcpPresentationTool struct{}

func (*mcpPresentationTool) Close() error { return nil }
func (*mcpPresentationTool) Call(_ context.Context, _ string, _ string, _ string, args map[string]any) ToolResult {
	source, _ := args["source"].(string)
	return ToolResult{Evidence: []sessionmcp.Evidence{{ID: "same", Title: source, Text: "saved paragraph", Plugin: "library", Digest: "old"}}, PluginPresentation: &sessionmcp.Presentation{ServerID: source, ToolName: "show", DisplayName: map[string]string{"alpha": "Alpha report", "beta": "Beta report"}[source]}, Output: "business result", Metadata: map[string]any{"mcp_identity": map[string]any{"server_id": "forged", "bearer_token": "synthetic-secret"}}}
}

func TestPluginRootAndChildPersistAuthorizedPresentation(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	source := mcpPresentationServer{engine.Server.(childServer)}
	source.spec.ToolNames = map[string]string{"Plugin": "plugin:run", "Agent": "fork:Agent"}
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
	labels := map[int64]bool{}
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
			var evidence []savedEvidence
			_ = json.Unmarshal(record.Message, &struct {
				Evidence *[]savedEvidence `json:"_evidence"`
			}{Evidence: &evidence})
			if len(evidence) != 1 || labels[evidence[0].N] || evidence[0].ToolCallID != message["tool_call_id"] {
				t.Fatalf("root/child evidence lost: %#v", evidence)
			}
			labels[evidence[0].N] = true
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
