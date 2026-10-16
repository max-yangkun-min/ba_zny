package execution

import (
	"context"
	"errors"
	"strings"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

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
