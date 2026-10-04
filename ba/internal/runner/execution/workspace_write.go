package execution

import (
	"context"
	"errors"
	"strings"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

// Planning mutations reuse the daemon's existing confined write operation.
// The filesystem owner resolves parent links and rejects a symlink target.
func workspaceWriteParams(path, root string, tags []string) (daemonrpc.BeginFileWriteParams, error) {
	if strings.TrimSpace(root) == "" {
		return daemonrpc.BeginFileWriteParams{}, errors.New("write workspace root is unavailable")
	}
	params := daemonrpc.BeginFileWriteParams{Path: path, Root: root, Tags: tags}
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
