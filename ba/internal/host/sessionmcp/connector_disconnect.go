package sessionmcp

import (
	"context"
	"errors"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Disconnect uses an admission captured before local revocation. Its result is
// discarded: logout must never persist or resurrect a cleared connection.
func (d *Dispatcher) Disconnect(ctx context.Context, id Identity, admitted Admission) error {
	if admitted.Connector == nil || admitted.Connector.Lifecycle.Disconnect == nil {
		return nil
	}
	hook := admitted.Connector.Lifecycle.Disconnect
	if hook.Server != admitted.Server {
		return errors.New("连接器退出入口无效")
	}
	entry, err := d.acquireForPurpose(ctx, id, admitted, ConnectionPurpose)
	if err != nil {
		return err
	}
	_, err = entry.session.CallTool(ctx, &mcp.CallToolParams{Name: hook.Tool, Arguments: map[string]any{}, Meta: invocationMeta(id, admitted)})
	d.release(id, admitted, entry, true)
	return err
}
