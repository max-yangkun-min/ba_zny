package sessionmcp

import (
	"context"
	"fmt"
	"strings"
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
		{name: "individual schema limit unchanged", count: 1, schemaDescription: 33000},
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
