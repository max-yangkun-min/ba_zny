package serverapi

import "context"

// SessionMaintenance calls retained Python business/file operations while Go
// holds the history lock. The callback must never acquire that same lock.
func (c *Client) SessionMaintenance(ctx context.Context, input, output any) error {
	return c.post(ctx, "/internal/runner/session-maintenance", input, output)
}
