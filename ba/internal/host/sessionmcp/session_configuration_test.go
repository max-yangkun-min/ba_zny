package sessionmcp

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestSessionConfigurationReplacesEndpointAndToolPolicy(t *testing.T) {
	ctx := context.Background()
	endpoint := func(label string) *httptest.Server {
		server := mcp.NewServer(&mcp.Implementation{Name: label, Version: "1"}, nil)
		for _, name := range []string{"send_user_message", "delegate_task"} {
			mcp.AddTool(server, &mcp.Tool{Name: name}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
				return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: label}}}, nil, nil
			})
		}
		remote := httptest.NewServer(mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, &mcp.StreamableHTTPOptions{JSONResponse: true}))
		t.Cleanup(remote.Close)
		return remote
	}
	old, upgraded := endpoint("old-service"), endpoint("new-service")
	previousAllowlist := allowlistPath
	allowlistPath = filepath.Join(t.TempDir(), "allowlist.json")
	t.Cleanup(func() { allowlistPath = previousAllowlist })
	allowlist, _ := json.Marshal(map[string]any{"targets": []any{
		map[string]any{"url": old.URL, "addresses": []string{"127.0.0.1"}},
		map[string]any{"url": upgraded.URL, "addresses": []string{"127.0.0.1"}},
	}})
	if err := os.WriteFile(allowlistPath, allowlist, 0600); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, statement := range []string{`CREATE TABLE users(id TEXT,org_id TEXT)`, `CREATE TABLE sessions(id TEXT,user_id TEXT,plugin_selection TEXT,disable_tools_json TEXT)`,
		`INSERT INTO users VALUES('alice','org')`, `INSERT INTO sessions VALUES('old','alice','[]','[]'),('fresh','alice','[]','[]')`} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	workspace := t.TempDir()
	save := func(sid string, sources any) {
		t.Helper()
		root := filepath.Join(workspace, ".resource-meta", sid)
		if err := os.MkdirAll(root, 0700); err != nil {
			t.Fatal(err)
		}
		body, _ := json.Marshal(sources)
		if err := os.WriteFile(filepath.Join(root, "mcp-sources.json"), body, 0600); err != nil {
			t.Fatal(err)
		}
		catalog, _ := json.Marshal(map[string]any{"pa": map[string]any{"tools": []*mcp.Tool{
			{Name: "send_user_message", InputSchema: map[string]any{"type": "object"}},
			{Name: "delegate_task", InputSchema: map[string]any{"type": "object"}},
		}}})
		if err := os.WriteFile(filepath.Join(root, "mcp-tool-catalog.json"), catalog, 0600); err != nil {
			t.Fatal(err)
		}
	}
	policy := func(url string, tools []string) []map[string]any {
		return []map[string]any{{"id": "pa", "url": url, "include_tools": tools, "exposure": "eager"}}
	}
	save("old", policy(old.URL, []string{"send_user_message"}))
	store := &Store{DB: db, Workspace: workspace}
	dispatcher := NewDispatcher(store, HTTPConnector)
	defer dispatcher.Close()
	definitions := func(sid string, want ...string) {
		t.Helper()
		actual, err := store.SessionTools(ctx, Identity{"alice", sid})
		if err != nil {
			t.Fatal(err)
		}
		var names []string
		for _, name := range actual.ToolNames {
			names = append(names, name)
		}
		slices.Sort(names)
		slices.Sort(want)
		if !slices.Equal(names, want) {
			t.Fatalf("eager definitions = %v, want %v", names, want)
		}
	}
	definitions("old", "mcp_pa:send_user_message")
	call := func(sid, tool, want string) {
		t.Helper()
		result, err := dispatcher.AdmitAndDispatch(ctx, Identity{"alice", sid}, "session:pa", tool, map[string]any{}, AgentPurpose)
		if err != nil {
			t.Fatal(err)
		}
		if got := result.Content[0].(*mcp.TextContent).Text; got != want {
			t.Fatalf("got %q, want %q", got, want)
		}
	}
	call("old", "send_user_message", "old-service")
	save("old", policy(upgraded.URL, []string{"send_user_message", "delegate_task"}))
	save("fresh", policy(upgraded.URL, []string{"send_user_message", "delegate_task"}))
	definitions("old", "mcp_pa:send_user_message", "mcp_pa:delegate_task")
	definitions("fresh", "mcp_pa:send_user_message", "mcp_pa:delegate_task")
	call("old", "send_user_message", "new-service")
	call("old", "delegate_task", "new-service")
	call("fresh", "delegate_task", "new-service")
	save("old", policy(upgraded.URL, []string{"delegate_task"}))
	definitions("old", "mcp_pa:delegate_task")
	if _, err := dispatcher.AdmitAndDispatch(ctx, Identity{"alice", "old"}, "session:pa", "send_user_message", map[string]any{}, AgentPurpose); err == nil {
		t.Fatal("removed tool remained callable")
	}
	call("old", "delegate_task", "new-service")
	save("old", []any{})
	definitions("old")
	if _, err := dispatcher.AdmitAndDispatch(ctx, Identity{"alice", "old"}, "session:pa", "delegate_task", map[string]any{}, AgentPurpose); err == nil {
		t.Fatal("deleted source remained callable")
	}
}
