package sessionmcp

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestSSEPoolSurvivesSetupContextAndPinsMessageOrigin(t *testing.T) {
	server := mcp.NewServer(&mcp.Implementation{Name: "test", Version: "1"}, nil)
	mcp.AddTool(server, &mcp.Tool{Name: "echo"}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
		return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "done"}}}, nil, nil
	})
	remote := httptest.NewServer(mcp.NewSSEHandler(func(*http.Request) *mcp.Server { return server }, nil))
	defer remote.Close()
	previous := allowlistPath
	allowlistPath = filepath.Join(t.TempDir(), "allowlist.json")
	t.Cleanup(func() { allowlistPath = previous })
	raw, _ := json.Marshal(map[string]any{"targets": []any{map[string]any{"url": remote.URL, "addresses": []string{"127.0.0.1"}}}})
	if err := os.WriteFile(allowlistPath, raw, 0600); err != nil {
		t.Fatal(err)
	}
	authority := &httpTestAuthority{Admission{ID: "crm", Transport: "sse", URL: remote.URL}}
	dispatcher := NewDispatcher(authority, HTTPConnector)
	defer dispatcher.Close()
	id := Identity{"alice", "one"}
	if _, err := dispatcher.Inspect(context.Background(), id, "crm", AgentPurpose); err != nil {
		t.Fatal(err)
	}
	if _, err := dispatcher.AdmitAndDispatch(context.Background(), id, "crm", "echo", nil, AgentPurpose); err != nil {
		t.Fatal(err)
	}
	transport, err := newPinnedTransport(source{URL: remote.URL}, 4<<20)
	if err != nil {
		t.Fatal(err)
	}
	transport.ssePaths = true
	request := httptest.NewRequest("POST", "https://another.invalid/messages", nil)
	if _, err = transport.RoundTrip(request); err == nil {
		t.Fatal("SSE message endpoint escaped authorized origin")
	}
}
