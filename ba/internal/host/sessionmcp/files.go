package sessionmcp

import (
	"context"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// FileRequest is separate from the plugin's business arguments. Only the
// gateway-selected session workspace is eligible for these grants.
type FileRequest struct {
	Read  []string `json:"read,omitempty"`
	Write string   `json:"write,omitempty"`
}
type fileRequestKey struct{}

func WithFileRequest(ctx context.Context, request FileRequest) context.Context {
	return context.WithValue(ctx, fileRequestKey{}, request)
}

type FileCall interface {
	Meta() map[string]any
	Secrets() []string
	Finish() (map[string]any, error)
	Close()
}
type FileAccess interface {
	Begin(context.Context, Identity, Admission, FileRequest) (FileCall, error)
}

// The output descriptor is inserted here, never accepted from the plugin.
func trustedFileResult(result *mcp.CallToolResult, metadata map[string]any) {
	if metadata != nil {
		result.Meta = mcp.Meta{Namespace + "file_result": metadata}
	}
}
