package execution

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

// Attachment markers are external input. Reuse the daemon's project-confined
// reader so canonical targets, including symlinks, remain under the workspace.
// Explicit agent Read calls keep their separate, unrestricted tool semantics.
func workspaceReadParams(path, root string, maxBytes int) (daemonrpc.ReadFileParams, error) {
	if strings.TrimSpace(root) == "" {
		return daemonrpc.ReadFileParams{}, errors.New("attachment workspace root is unavailable")
	}
	return daemonrpc.ReadFileParams{Path: path, Root: root, MaxBytes: int64(maxBytes)}, nil
}
func decodeWorkspaceRead(raw json.RawMessage, err error) ([]byte, error) {
	if err != nil {
		return nil, err
	}
	var value daemonrpc.ReadFileResult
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
	return decodeWorkspaceRead(s.client.Call(ctx, "attachment-"+newID(), daemonrpc.MethodReadFile, params, nil))
}
func (d *desktop) ReadWorkspaceFile(ctx context.Context, path, root string, maxBytes int) ([]byte, error) {
	params, err := workspaceReadParams(path, root, maxBytes)
	if err != nil {
		return nil, err
	}
	return decodeWorkspaceRead(d.call(ctx, daemonrpc.MethodReadFile, params, 120*time.Second))
}
