package sessionmcp

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

type managedTestAuthority struct {
	httpTestAuthority
	disabled atomic.Bool
}

func (a *managedTestAuthority) Admit(ctx context.Context, id Identity, source string, purpose Purpose) (Admission, error) {
	if id.UserID != "alice" || a.disabled.Load() {
		return Admission{}, errors.New("binding disabled or not owned")
	}
	return a.httpTestAuthority.Admit(ctx, id, source, purpose)
}
func (a *managedTestAuthority) RecordConnectionResult(context.Context, Identity, Admission, Purpose, *mcp.CallToolResult) error {
	return nil
}

func TestManagedRemoteMCPInjectsPrivateBindingAndDisablesWithoutSandboxFallback(t *testing.T) {
	server := mcp.NewServer(&mcp.Implementation{Name: "superwork", Version: "1"}, nil)
	var calls atomic.Int32
	mcp.AddTool(server, &mcp.Tool{Name: "message_send"}, func(_ context.Context, req *mcp.CallToolRequest, args struct {
		ConnectionID   string            `json:"connection_id"`
		Text           string            `json:"text"`
		ReferenceScope map[string]string `json:"reference_scope"`
	}) (*mcp.CallToolResult, any, error) {
		calls.Add(1)
		if args.ConnectionID != "owned-connection" {
			t.Error("wrong SW binding", args.ConnectionID)
		}
		if args.ReferenceScope["app_id"] != "reference-origin-app" {
			t.Error("reference provenance was rewritten", args.ReferenceScope)
		}
		meta, _ := json.Marshal(req.Params.Meta)
		if strings.Contains(string(meta), "sk-blade-v3-private") {
			t.Error("PAT entered tool metadata")
		}
		return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: args.Text}}}, nil, nil
	})
	handler := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, &mcp.StreamableHTTPOptions{JSONResponse: true})
	remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer sk-blade-v3-private" {
			t.Error("PAT missing from transport")
		}
		handler.ServeHTTP(w, r)
	}))
	defer remote.Close()
	authority := &managedTestAuthority{httpTestAuthority: httpTestAuthority{admitted: Admission{ID: "plugin:connector.builtin.feishu/feishu", Plugin: "connector.builtin.feishu", Transport: "streamable-http", URL: remote.URL, BearerToken: "sk-blade-v3-private", CredentialRevision: "1", DeploymentEndpoint: true, FixedArguments: map[string]any{"connection_id": "owned-connection"}, PublicBinding: &PublicBinding{ConnectionID: "owned-connection", AppID: "current-app"}, Connector: &ConnectorDefinition{}}}}
	dispatcher := NewDispatcher(authority, HTTPConnector)
	defer dispatcher.Close()
	ctx := context.Background()
	identity := Identity{"alice", "session"}
	source := authority.admitted.ID
	tools, e := dispatcher.Inspect(ctx, identity, source, AgentPurpose)
	if e != nil || len(tools) != 1 {
		t.Fatal(tools, e)
	}
	schema, _ := json.Marshal(tools[0].InputSchema)
	if strings.Contains(string(schema), "connection_id") {
		t.Fatal("host binding exposed in public tool parameters", string(schema))
	}
	if !strings.Contains(string(schema), "reference_scope") {
		t.Fatal("reference provenance hidden from caller", string(schema))
	}
	input := map[string]any{"text": "hello", "reference_scope": map[string]string{"connection_id": "owned-connection", "app_id": "reference-origin-app"}}
	result, e := dispatcher.AdmitAndDispatch(ctx, identity, source, "message_send", input, AgentPurpose)
	if e != nil || result == nil || calls.Load() != 1 {
		t.Fatal(result, e, calls.Load())
	}
	if _, exists := input["connection_id"]; exists {
		t.Fatal("caller arguments mutated")
	}
	if _, e = dispatcher.AdmitAndDispatch(ctx, identity, source, "message_send", map[string]any{"text": "hello", "connection_id": "someone-else"}, AgentPurpose); e == nil || calls.Load() != 1 {
		t.Fatal("caller replaced binding", e)
	}
	if _, e = dispatcher.AdmitAndDispatch(ctx, Identity{"bob", "other"}, source, "message_send", input, AgentPurpose); e == nil || calls.Load() != 1 {
		t.Fatal("cross user binding")
	}
	authority.disabled.Store(true)
	if _, e = dispatcher.AdmitAndDispatch(ctx, identity, source, "message_send", input, AgentPurpose); e == nil || calls.Load() != 1 {
		t.Fatal("disabled binding used pooled connection")
	}
}
