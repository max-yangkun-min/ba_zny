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

	// Existing public Web tool calls retain their original card behavior.
	webResult, err := dispatcher.Run(context.Background(), Identity{"alice", "one"}, "cars", "echo", nil, WebPurpose, workspace)
	if err != nil || webResult.Presentation == nil || webResult.Presentation.UI == nil {
		t.Fatal("existing Web card behavior changed", webResult, err)
	}
	authority.mu.Lock()
	authority.revoked = true
	authority.mu.Unlock()
	if _, err = dispatcher.AdmitAndDispatch(context.Background(), Identity{"alice", "one"}, "cars", "echo", nil, WebPurpose); err == nil {
		t.Fatal("archived app bypassed current authorization")
	}
}

func TestStandaloneAppRunReturnsWireResultWithoutArchiving(t *testing.T) {
	dispatcher := NewDispatcher(&testAuthority{revision: "1"}, func(ctx context.Context, _ Identity, _ Admission) (*mcp.ClientSession, error) {
		server := mcp.NewServer(&mcp.Implementation{Name: "test", Version: "1"}, nil)
		mcp.AddTool(server, &mcp.Tool{Name: "echo", Meta: mcp.Meta{"ui": map[string]any{"resourceUri": "ui://app/editor"}}}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
			return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "ok"}}, StructuredContent: map[string]any{"document": "full value"}}, nil, nil
		})
		left, right := mcp.NewInMemoryTransports()
		session, err := server.Connect(ctx, left, nil)
		if err != nil {
			return nil, err
		}
		t.Cleanup(func() { session.Close() })
		return mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, right, nil)
	})
	defer dispatcher.Close()
	root := t.TempDir()
	result, err := dispatcher.Run(context.Background(), Identity{"alice", "one"}, "cars", "echo", nil, WebPurpose, root, RunOptions{AppOnly: true})
	if err != nil || result.AppResponse == nil || result.AppResponse.StructuredContent == nil || result.Presentation != nil {
		t.Fatal(result, err)
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 0 {
		t.Fatal("Web call archived data", entries, err)
	}
}

func TestSharedAppResourceValidation(t *testing.T) {
	for _, tc := range []struct {
		name, mime, text string
		blob             []byte
		valid            bool
	}{
		{name: "valid", mime: "text/html;profile=mcp-app", text: "<main>private-value</main>", valid: true},
		{name: "type", mime: "text/plain", text: "wrong"},
		{name: "profile", mime: "text/html", text: "wrong"},
		{name: "size", mime: "text/html;profile=mcp-app", text: strings.Repeat("x", (2<<20)+1)},
		{name: "utf8", mime: "text/html;profile=mcp-app", blob: []byte{0xff}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dispatcher := NewDispatcher(&testAuthority{revision: "1", sensitive: []string{"private-value"}}, func(ctx context.Context, _ Identity, _ Admission) (*mcp.ClientSession, error) {
				server := mcp.NewServer(&mcp.Implementation{Name: "test", Version: "1"}, nil)
				server.AddResource(&mcp.Resource{URI: "ui://app/editor", Name: "editor"}, func(context.Context, *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
					return &mcp.ReadResourceResult{Contents: []*mcp.ResourceContents{{URI: "ui://app/editor", MIMEType: tc.mime, Text: tc.text, Blob: tc.blob, Meta: mcp.Meta{"private": "secret", "ui": map[string]any{"value": "private-value"}}}}}, nil
				})
				left, right := mcp.NewInMemoryTransports()
				session, err := server.Connect(ctx, left, nil)
				if err != nil {
					return nil, err
				}
				t.Cleanup(func() { session.Close() })
				return mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, right, nil)
			})
			defer dispatcher.Close()
			resource, err := dispatcher.ReadAppResource(context.Background(), Identity{"alice", "one"}, "cars", "ui://app/editor")
			if tc.valid {
				if err != nil {
					t.Fatal(err)
				}
				raw, _ := json.Marshal(resource)
				if strings.Contains(string(raw), "private-value") || resource.Meta["private"] != nil || resource.Meta["ui"] == nil {
					t.Fatal("invalid redaction", string(raw))
				}
			} else if err == nil {
				t.Fatal("invalid resource accepted")
			}
		})
	}
}
