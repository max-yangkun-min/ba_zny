package sessionmcp

import (
	"context"
	"encoding/json"
	"strings"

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

func trustedFileResult(result *mcp.CallToolResult, metadata map[string]any) {
	if metadata != nil {
		result.Meta = mcp.Meta{Namespace + "file_result": metadata}
	}
}

// ArtifactFileCall adapts explicit session file grants to a managed service's
// private artifacts. It never exposes local paths, fetch URLs or credentials.
type ArtifactFileCall interface {
	Prepare(*mcp.Tool, map[string]any) (map[string]any, error)
	Complete(*mcp.CallToolResult) error
}

func describeArtifactFiles(tool *mcp.Tool) {
	raw, _ := json.Marshal(tool.InputSchema)
	var schema struct {
		Properties map[string]any `json:"properties"`
	}
	if json.Unmarshal(raw, &schema) == nil && schema.Properties["artifact_id"] != nil {
		tool.Description += "\n使用当前会话文件时，在lazy_tool_run提供files.read:[相对文件路径]，省略artifact_id，由BA安全暂存并注入；不能同时提供artifact_id和files.read。重试复用原request_id。"
	}
	if strings.Contains(tool.Name, "download") {
		tool.Description += "\n需要把下载产物保存到当前会话时，在lazy_tool_run提供files.write:输出文件名；BA会鉴权取回并核对文件，不要自行拼接下载URL或索取SW凭据。"
	}
}

// ArtifactFileAccess rejects stale reference scope before any session file IO
// or MCP transport setup; ordinary file grants retain their existing behavior.
type ArtifactFileAccess interface {
	CheckArtifactRequest(context.Context, Identity, Admission, map[string]any, FileRequest) error
}
