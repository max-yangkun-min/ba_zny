package execution

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

// Attachment markers are external input. Reuse the daemon's project-confined
// reader so canonical targets, including symlinks, remain under the workspace.
// Explicit agent Read calls keep their separate, unrestricted tool semantics.
func workspaceReadParams(path, root string, maxBytes int) (map[string]any, error) {
	if strings.TrimSpace(root) == "" {
		return nil, errors.New("attachment workspace root is unavailable")
	}
	return map[string]any{"path": path, "root": root, "max_bytes": maxBytes, "agent_access": false}, nil
}
func decodeWorkspaceRead(raw json.RawMessage, err error) ([]byte, error) {
	if err != nil {
		return nil, err
	}
	var value struct {
		Content string `json:"content_base64"`
	}
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil, err
	}
	return base64.StdEncoding.DecodeString(value.Content)
}
func (s *sandbox) ReadWorkspaceFile(ctx context.Context, path, root string, maxBytes int) ([]byte, error) {
	params, err := workspaceReadParams(path, root, maxBytes)
	if err != nil {
		return nil, err
	}
	return decodeWorkspaceRead(s.client.Call(ctx, "attachment-"+newID(), "read_file", params, nil))
}
func (d *desktop) ReadWorkspaceFile(ctx context.Context, path, root string, maxBytes int) ([]byte, error) {
	params, err := workspaceReadParams(path, root, maxBytes)
	if err != nil {
		return nil, err
	}
	return decodeWorkspaceRead(d.call(ctx, "read_file", params, 120*time.Second))
}
