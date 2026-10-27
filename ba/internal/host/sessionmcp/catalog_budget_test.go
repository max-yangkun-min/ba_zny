package sessionmcp

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestManagedToolCatalogBudgetDoesNotExpandOrdinarySources(t *testing.T) {
	for _, tc := range []struct {
		name                                  string
		count, description, schemaDescription int
		ordinary, managed                     bool
	}{
		{name: "more than ordinary tool count", count: 300, managed: true},
		{name: "more than ordinary definition bytes", count: 200, description: 3000, managed: true},
		{name: "managed count still bounded", count: 513},
		{name: "managed total bytes still bounded", count: 500, description: 3000, schemaDescription: 2000},
		{name: "ordinary schema still bounded", count: 1, schemaDescription: 33000, managed: true},
		{name: "managed real schema size allowed", count: 1, schemaDescription: 142000, managed: true},
		{name: "managed schema boundary allowed", count: 1, schemaDescription: (256 << 10) - 34, managed: true},
		{name: "managed schema boundary exceeded", count: 1, schemaDescription: (256 << 10) - 33},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := mcp.NewServer(&mcp.Implementation{Name: "catalog", Version: "1"}, nil)
			for i := 0; i < tc.count; i++ {
				server.AddTool(&mcp.Tool{Name: fmt.Sprintf("docs_get_%03d", i), Description: strings.Repeat("d", tc.description), InputSchema: map[string]any{"type": "object", "description": strings.Repeat("s", tc.schemaDescription)}}, func(context.Context, *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
					t.Error("catalog discovery executed a business operation")
					return nil, nil
				})
			}
			left, right := mcp.NewInMemoryTransports()
			ctx := context.Background()
			backend, err := server.Connect(ctx, left, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer backend.Close()
			client, err := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, right, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			_, err = listToolsForAdmission(ctx, client, nil, Admission{})
			if (err == nil) != tc.ordinary {
				t.Fatalf("ordinary source budget changed: %v", err)
			}
			tools, err := listToolsForAdmission(ctx, client, nil, Admission{ExpandedToolCatalog: true})
			if (err == nil) != tc.managed {
				t.Fatalf("managed source: count=%d err=%v", len(tools), err)
			}
			if err == nil && len(tools) != tc.count {
				t.Fatal("catalog silently truncated", len(tools))
			}
		})
	}
}

func TestManagedRealDocumentSchemaDoesNotBlockMessageDiscovery(t *testing.T) {
	raw, err := os.ReadFile("testdata/feishu_docs_blocks_create.tool.json")
	if err != nil {
		t.Fatal(err)
	}
	var document mcp.Tool
	if err := json.Unmarshal(raw, &document); err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(document.InputSchema)
	if len(encoded) != 142581 {
		t.Fatalf("real schema fixture changed: %d", len(encoded))
	}
	server := mcp.NewServer(&mcp.Implementation{Name: "superwork", Version: "1"}, nil)
	var calls atomic.Int32
	neverCall := func(context.Context, *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		calls.Add(1)
		return &mcp.CallToolResult{}, nil
	}
	server.AddTool(&document, neverCall)
	server.AddTool(&mcp.Tool{Name: "message_send", InputSchema: map[string]any{"type": "object", "properties": map[string]any{"connection_id": map[string]any{"type": "string"}, "text": map[string]any{"type": "string"}}, "required": []string{"connection_id", "text"}}}, neverCall)
	handler := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, &mcp.StreamableHTTPOptions{JSONResponse: true})
	remote := httptest.NewServer(handler)
	defer remote.Close()
	authority := &httpTestAuthority{admitted: Admission{ID: "managed-feishu", Transport: "streamable-http", URL: remote.URL, DeploymentEndpoint: true, ExpandedToolCatalog: true, FixedArguments: map[string]any{"connection_id": "owned-connection"}}}
	dispatcher := NewDispatcher(authority, HTTPConnector)
	defer dispatcher.Close()
	tools, err := dispatcher.Inspect(context.Background(), Identity{"alice", "session"}, authority.admitted.ID, AgentPurpose)
	if err != nil {
		t.Fatal(err)
	}
	found := map[string]*mcp.Tool{}
	for _, tool := range tools {
		found[tool.Name] = tool
	}
	if len(found) != 2 || found["message_send"] == nil || found["docs_blocks_create"] == nil {
		t.Fatalf("catalog lost tools: %v", found)
	}
	visible, _ := json.Marshal(found["docs_blocks_create"].InputSchema)
	var public map[string]any
	_ = json.Unmarshal(visible, &public)
	props := public["properties"].(map[string]any)
	if props["connection_id"] != nil || props["reference_scope"] == nil || props["data"] == nil {
		t.Fatal("schema fields were stripped or private binding exposed")
	}
	if calls.Load() != 0 {
		t.Fatal("discovery executed a business operation")
	}
	authority.admitted.ExpandedToolCatalog = false
	_, err = dispatcher.Inspect(context.Background(), Identity{"alice", "session"}, authority.admitted.ID, AgentPurpose)
	if err == nil || !strings.Contains(err.Error(), "tool=docs_blocks_create") || !strings.Contains(err.Error(), "actual=142581 limit=32000") {
		t.Fatalf("ordinary schema guard/diagnostic lost: %v", err)
	}
}

func TestSchemaDiagnosticsDoNotEchoURLLikeToolNames(t *testing.T) {
	if got := schemaDiagnosticToolName("https://private.example/token?secret=hidden"); got != "[redacted]" {
		t.Fatalf("unsafe tool name echoed: %s", got)
	}
	if got := schemaDiagnosticToolName("docs_blocks_create"); got != "docs_blocks_create" {
		t.Fatal(got)
	}
}

func TestManagedToolCatalogTotalByteBoundary(t *testing.T) {
	for _, excess := range []int{0, 1} {
		t.Run(fmt.Sprintf("excess_%d", excess), func(t *testing.T) {
			server := mcp.NewServer(&mcp.Implementation{Name: "catalog", Version: "1"}, nil)
			used := 0
			for i := 0; i < 9; i++ {
				schema := map[string]any{"type": "object", "description": ""}
				tool := &mcp.Tool{Name: fmt.Sprintf("docs_%d", i), InputSchema: schema}
				base, _ := json.Marshal(tool)
				padding := 240 << 10
				if i == 8 {
					padding = (2 << 20) + excess - used - len(base)
				}
				schema["description"] = strings.Repeat("s", padding)
				encoded, _ := json.Marshal(tool)
				used += len(encoded)
				server.AddTool(tool, func(context.Context, *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
					t.Error("catalog discovery executed a business operation")
					return nil, nil
				})
			}
			if used != (2<<20)+excess {
				t.Fatalf("incorrect boundary fixture: %d", used)
			}
			left, right := mcp.NewInMemoryTransports()
			ctx := context.Background()
			backend, err := server.Connect(ctx, left, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer backend.Close()
			client, err := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, right, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			tools, err := listToolsForAdmission(ctx, client, nil, Admission{ExpandedToolCatalog: true})
			if excess == 0 && (err != nil || len(tools) != 9) {
				t.Fatalf("exact total budget rejected: %d %v", len(tools), err)
			}
			if excess == 1 && (err == nil || !strings.Contains(err.Error(), "tool definitions exceed size limit")) {
				t.Fatalf("total budget expanded: %v", err)
			}
		})
	}
}
