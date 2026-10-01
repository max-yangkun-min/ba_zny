package execution

import (
	"context"
	"encoding/base64"
	"errors"
	"strings"
	"time"
)

// Planning mutations reuse the daemon's existing confined write operation.
// The filesystem owner resolves parent links and rejects a symlink target.
func workspaceWriteParams(path, root string, content []byte, tags []string) (map[string]any, error) {
	if strings.TrimSpace(root) == "" {
		return nil, errors.New("write workspace root is unavailable")
	}
	params := map[string]any{"path": path, "root": root, "agent_access": false,
		"content_base64": base64.StdEncoding.EncodeToString(content)}
	if len(tags) > 0 {
		params["tags"] = tags
	}
	return params, nil
}

func (s *sandbox) WriteWorkspaceFile(ctx context.Context, path, root string, content []byte, tags ...string) error {
	params, err := workspaceWriteParams(path, root, content, tags)
	if err != nil {
		return err
	}
	_, err = s.client.Call(ctx, "write-"+newID(), "write_file", params, nil)
	return err
}

func (d *desktop) WriteWorkspaceFile(ctx context.Context, path, root string, content []byte, _ ...string) error {
	params, err := workspaceWriteParams(path, root, content, nil)
	if err != nil {
		return err
	}
	_, err = d.call(ctx, "write_file", params, 120*time.Second)
	return err
}
