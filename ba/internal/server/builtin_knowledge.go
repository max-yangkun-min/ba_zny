package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"os"
	"path/filepath"
)

func builtinKnowledgeConnector(api *serverapi.Client, next sessionmcp.Connector) sessionmcp.Connector {
	return func(ctx context.Context, id sessionmcp.Identity, admitted sessionmcp.Admission) (*mcp.ClientSession, error) {
		if admitted.Plugin != "knowledge-library" || admitted.Transport != "builtin" {
			return next(ctx, id, admitted)
		}
		server := mcp.NewServer(&mcp.Implementation{Name: "blade-knowledge-library", Version: "1"}, &mcp.ServerOptions{Capabilities: &mcp.ServerCapabilities{
			Logging: &mcp.LoggingCapabilities{},
			Tools:   &mcp.ToolCapabilities{ListChanged: true},
		}})
		server.AddReceivingMiddleware(func(next mcp.MethodHandler) mcp.MethodHandler {
			return func(ctx context.Context, method string, request mcp.Request) (mcp.Result, error) {
				switch method {
				case "tools/list":
					var result mcp.ListToolsResult
					raw, err := os.ReadFile(filepath.Join(admitted.PackageRoot, "tools.json"))
					if err == nil {
						err = json.Unmarshal(raw, &result)
					}
					return &result, err
				case "tools/call":
					params, ok := request.GetParams().(*mcp.CallToolParamsRaw)
					if !ok {
						return nil, errors.New("知识库工具调用无效")
					}
					arguments := params.Arguments
					if len(arguments) == 0 || bytes.Equal(arguments, []byte("null")) {
						arguments = json.RawMessage(`{}`)
					}
					var result mcp.CallToolResult
					err := api.BuiltinKnowledge(ctx, id, method, map[string]any{"name": params.Name, "arguments": arguments, "meta": params.Meta}, &result)
					return &result, err
				default:
					return next(ctx, method, request)
				}
			}
		})
		left, right := mcp.NewInMemoryTransports()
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
