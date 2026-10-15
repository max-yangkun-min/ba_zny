package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/url"

	"github.com/blade-hq/blade-agent/ba/internal/apprpc"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Application providers use the existing dispatcher, rather than a second runner path.
func appToolConnector(gateway *apprpc.Gateway, next sessionmcp.Connector) sessionmcp.Connector {
	return func(ctx context.Context, id sessionmcp.Identity, admitted sessionmcp.Admission) (*mcp.ClientSession, error) {
		endpoint, err := url.Parse(admitted.URL)
		if err != nil || endpoint.Scheme != "blade-rpc" {
			return next(ctx, id, admitted)
		}
		if !apprpc.ValidProvider(endpoint.Host) || endpoint.Path != "" || endpoint.RawQuery != "" || endpoint.Fragment != "" || endpoint.User != nil || admitted.BearerToken == "" || id.UserID == "" {
			return nil, errors.New("应用工具来源无效")
		}
		server := mcp.NewServer(&mcp.Implementation{Name: "blade-app-tools", Version: "1"}, &mcp.ServerOptions{Capabilities: &mcp.ServerCapabilities{
			Logging: &mcp.LoggingCapabilities{},
			Tools:   &mcp.ToolCapabilities{ListChanged: true},
		}})
		// The dispatcher reads live definitions before each call. Do not freeze
		// provider tools in this pooled adapter across application reconnects.
		server.AddReceivingMiddleware(func(next mcp.MethodHandler) mcp.MethodHandler {
			return func(ctx context.Context, method string, request mcp.Request) (mcp.Result, error) {
				switch method {
				case "tools/list":
					var result mcp.ListToolsResult
					err := gateway.Call(ctx, id.UserID, endpoint.Host, admitted.BearerToken, method, map[string]any{}, &result)
					return &result, err
				case "tools/call":
					params, ok := request.GetParams().(*mcp.CallToolParamsRaw)
					if !ok {
						return nil, errors.New("应用工具调用无效")
					}
					arguments := params.Arguments
					if len(arguments) == 0 || bytes.Equal(arguments, []byte("null")) {
						arguments = json.RawMessage(`{}`)
					}
					var result mcp.CallToolResult
					err := gateway.Call(ctx, id.UserID, endpoint.Host, admitted.BearerToken, method, map[string]any{"name": params.Name, "arguments": arguments, "sessionId": id.SessionID}, &result)
					return &result, err
				default:
					return next(ctx, method, request)
				}
			}
		})
		left, right := mcp.NewInMemoryTransports()
		// Pooled client owns the lifetime. Connect's request context only limits setup.
		session, err := server.Connect(context.WithoutCancel(ctx), left, nil)
		if err != nil {
			return nil, err
		}
		client, err := sessionmcp.InvocationClient(id, admitted).Connect(ctx, right, nil)
		if err != nil {
			_ = session.Close()
			return nil, err
		}
		return client, nil
	}
}
