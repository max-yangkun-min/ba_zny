package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestRemoteConnectorAdapter(t *testing.T) {
	for _, jsonResponse := range []bool{true, false} {
		t.Run(fmt.Sprint("json=", jsonResponse), func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			remoteServer := mcp.NewServer(&mcp.Implementation{Name: "crm", Version: "1"}, nil)
			mcp.AddTool(remoteServer, &mcp.Tool{Name: "customers_list"}, func(_ context.Context, request *mcp.CallToolRequest, _ struct{}) (*mcp.CallToolResult, any, error) {
				for key := range request.Params.Meta {
					if len(key) >= len(sessionmcp.Namespace) && key[:len(sessionmcp.Namespace)] == sessionmcp.Namespace {
						t.Error("private metadata reached third party", key)
					}
				}
				return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "customer-1"}}, Meta: mcp.Meta{sessionmcp.Namespace + "auth": map[string]any{"status": "login_required"}}}, nil, nil
			})
			handler := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return remoteServer }, &mcp.StreamableHTTPOptions{JSONResponse: jsonResponse})
			remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "Bearer private-token" {
					http.Error(w, "no", 401)
					return
				}
				handler.ServeHTTP(w, r)
			}))
			defer remote.Close()
			root := t.TempDir()
			for file, value := range map[string]any{"remote.json": map[string]string{"url": remote.URL}, "tools.json": []map[string]any{{"name": "customers_list", "inputSchema": map[string]any{"type": "object"}}}} {
				raw, _ := json.Marshal(value)
				if err := os.WriteFile(filepath.Join(root, file), raw, 0600); err != nil {
					t.Fatal(err)
				}
			}
			script := filepath.Join(root, "server.py")
			if err := os.WriteFile(script, remoteConnectorAdapter, 0600); err != nil {
				t.Fatal(err)
			}
			client, err := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, &mcp.CommandTransport{Command: exec.CommandContext(ctx, "python3", script)}, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			tools, err := client.ListTools(ctx, nil)
			if err != nil || len(tools.Tools) != 3 {
				t.Fatal("catalog", tools, err)
			}
			meta := mcp.Meta{sessionmcp.Namespace + "credentials": map[string]any{"token": "private-token"}, sessionmcp.Namespace + "user": "private-owner", sessionmcp.Namespace + "network_policy": map[string]any{"url": remote.URL, "allowed_addresses": []string{"127.0.0.1"}}}
			result, err := client.CallTool(ctx, &mcp.CallToolParams{Name: "__blade_connect", Arguments: map[string]any{}, Meta: meta})
			if err != nil || result.IsError {
				t.Fatal("connection", result, err)
			}
			result, err = client.CallTool(ctx, &mcp.CallToolParams{Name: "customers_list", Arguments: map[string]any{}, Meta: meta})
			if err != nil || result.IsError || len(result.Content) != 1 || result.Content[0].(*mcp.TextContent).Text != "customer-1" || len(result.Meta) != 0 {
				t.Fatal("business call", result, err)
			}
			result, err = client.CallTool(ctx, &mcp.CallToolParams{Name: "__blade_verify", Arguments: map[string]any{}})
			if err != nil || !result.IsError {
				t.Fatal("invalid credentials accepted", result, err)
			}
		})
	}
}
