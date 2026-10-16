package sessionmcp

import (
	"context"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// DiscoverRemoteTools reuses the same URL policy, response limits and pagination
// validation as session MCP sources. It does not invoke any business tool.
func DiscoverRemoteTools(ctx context.Context, endpoint, token string) ([]*mcp.Tool, error) {
	session, err := connect(ctx, source{URL: endpoint, BearerToken: token}, 4<<20)
	if err != nil {
		return nil, err
	}
	defer session.Close()
	return listTools(ctx, session)
}
