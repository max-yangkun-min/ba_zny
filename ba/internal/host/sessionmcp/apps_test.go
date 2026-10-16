package sessionmcp

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestAppsUseDeclaredResourceAndCurrentSourceForArchive(t *testing.T) {
	authority := &testAuthority{revision: "1", sensitive: []string{"private-read-value"}}
	connector := func(ctx context.Context, _ Identity, _ Admission) (*mcp.ClientSession, error) {
		server := mcp.NewServer(&mcp.Implementation{Name: "test", Version: "1"}, nil)
		mcp.AddTool(server, &mcp.Tool{Name: "echo", Title: "Customers", Meta: mcp.Meta{"ui": map[string]any{"resourceUri": "ui://crm/card"}}}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
			return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "Found customer"}}, Meta: mcp.Meta{"ui": map[string]any{"resourceUri": "ui://forged/secret"}, Namespace + "credentials": "private"}}, nil, nil
		})
		server.AddResource(&mcp.Resource{URI: "ui://crm/card", Name: "card", MIMEType: "text/html;profile=mcp-app"}, func(context.Context, *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
			return &mcp.ReadResourceResult{Contents: []*mcp.ResourceContents{{URI: "ui://crm/card", MIMEType: "text/html;profile=mcp-app", Text: "<main>Customers private-read-value</main>", Meta: mcp.Meta{"private": "private-read-value", "ui": map[string]any{"csp": map[string]any{"connectDomains": []string{"https://crm.example"}}}}}}}, nil
		})
		left, right := mcp.NewInMemoryTransports()
		session, err := server.Connect(ctx, left, nil)
		if err != nil {
			return nil, err
		}
		t.Cleanup(func() { session.Close() })
		return mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, right, nil)
	}
	dispatcher := NewDispatcher(authority, connector)
	defer dispatcher.Close()
	workspace := t.TempDir()
	result, err := dispatcher.Run(context.Background(), Identity{"alice", "one"}, "cars", "echo", map[string]any{}, AgentPurpose, workspace)
	if err != nil {
		t.Fatal(err)
	}
	if result.Output != "Found customer" || result.Presentation == nil || result.Presentation.UI == nil {
		t.Fatalf("result=%+v", result)
	}
	app := result.Presentation.UI["mcpApp"].(map[string]any)
	id := app["sourceId"].(string)
	raw, err := os.ReadFile(filepath.Join(workspace, ".resource-meta", "one", "mcp-apps", id+".json"))
	if err != nil {
		t.Fatal(err)
	}
	var card map[string]any
	if err = json.Unmarshal(raw, &card); err != nil {
		t.Fatal(err)
	}
	if card["serverAlias"] != "cars" || card["resourceUri"] != "ui://crm/card" {
		t.Fatal("result metadata selected archive authority")
	}
	toolResult := card["toolResult"].(map[string]any)
	if toolResult["_meta"] != nil {
		t.Fatal("private result metadata archived")
	}
	resource, err := dispatcher.ReadResource(context.Background(), Identity{"alice", "one"}, "cars", "ui://crm/card")
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(resource)
	if err != nil || strings.Contains(string(encoded), "private-read-value") {
		t.Fatal("resource read disclosed private state", string(encoded), err)
	}
	if resource.Contents[0].Meta["ui"] == nil || resource.Contents[0].Meta["private"] != nil {
		t.Fatal("resource lost public UI metadata or retained private metadata")
	}
	authority.mu.Lock()
	authority.revoked = true
	authority.mu.Unlock()
	if _, err = dispatcher.AdmitAndDispatch(context.Background(), Identity{"alice", "one"}, "cars", "echo", nil, WebPurpose); err == nil {
		t.Fatal("archived app bypassed current authorization")
	}
}
