package sessionmcp

import (
	"context"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestInvocationClientBindsInitializationAndOverridesRequestIdentity(t *testing.T) {
	ctx := context.Background()
	server := mcp.NewServer(&mcp.Implementation{Name: "customer", Version: "1"}, nil)
	seen := make(chan string, 16)
	server.AddReceivingMiddleware(func(next mcp.MethodHandler) mcp.MethodHandler {
		return func(ctx context.Context, method string, request mcp.Request) (mcp.Result, error) {
			if method == "initialize" || method == "tools/call" {
				meta := request.GetParams().GetMeta()
				if meta[Namespace+"user"] != "alice" || meta[Namespace+"session"] != "one" || meta[Namespace+"credential_revision"] != "7" {
					t.Errorf("untrusted RPC identity: %v", meta)
				}
				if method == "tools/call" {
					policy, _ := meta[Namespace+"network_policy"].(map[string]any)
					if policy["epoch"] != "new" {
						t.Error("pooled network policy replaced fresh admission", policy)
					}
				}
				seen <- method
			}
			return next(ctx, method, request)
		}
	})
	mcp.AddTool(server, &mcp.Tool{Name: "echo"}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
		return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "ok"}}}, nil, nil
	})
	left, right := mcp.NewInMemoryTransports()
	serverSession, err := server.Connect(ctx, left, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer serverSession.Close()
	client, err := InvocationClient(Identity{"alice", "one"}, Admission{CredentialRevision: "7", Connector: &ConnectorDefinition{}, RemoteNetworkPolicy: map[string]any{"epoch": "old"}}).Connect(ctx, right, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	if _, err = client.CallTool(ctx, &mcp.CallToolParams{Name: "echo", Arguments: map[string]any{}, Meta: mcp.Meta{Namespace + "user": "mallory", Namespace + "network_policy": map[string]any{"epoch": "new"}}}); err != nil {
		t.Fatal(err)
	}
	if len(seen) != 2 {
		t.Fatalf("expected initialization and tool call, got %d", len(seen))
	}
	if first, second := <-seen, <-seen; first != "initialize" || second != "tools/call" {
		t.Fatalf("RPCs: %s, %s", first, second)
	}
}
