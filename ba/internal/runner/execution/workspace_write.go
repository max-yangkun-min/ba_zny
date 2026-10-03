package execution

import (
	"context"
	"errors"
	"strings"
)

// Planning mutations reuse the daemon's existing confined write operation.
// The filesystem owner resolves parent links and rejects a symlink target.
func workspaceWriteParams(path, root string, tags []string) (map[string]any, error) {
	if strings.TrimSpace(root) == "" {
		return nil, errors.New("write workspace root is unavailable")
	}
	params := map[string]any{"path": path, "root": root, "agent_access": false}
	if len(tags) > 0 {
		params["tags"] = tags
	}
	return params, nil
}

func (s *sandbox) WriteWorkspaceFile(ctx context.Context, path, root string, content []byte, tags ...string) error {
	params, err := workspaceWriteParams(path, root, tags)
	if err != nil {
		return err
	}
	return s.writeFile(ctx, params, content)
}

func (d *desktop) WriteWorkspaceFile(ctx context.Context, path, root string, content []byte, _ ...string) error {
	params, err := workspaceWriteParams(path, root, nil)
	if err != nil {
		return err
	}
	return d.writeFile(ctx, params, content)
}
