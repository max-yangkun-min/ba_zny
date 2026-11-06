package serverapi

import (
	"context"
	"time"
)

// SessionMaintenance calls retained Python business/file operations while Go
// holds the history lock. The callback must never acquire that same lock.
func (c *Client) SessionMaintenance(ctx context.Context, input, output any) error {
	return c.post(ctx, "/internal/runner/session-maintenance", input, output)
}

// PrepareQueueInput resolves retained business data only; Go owns delivery.
func (c *Client) PrepareQueueInput(ctx context.Context, input, output any) error {
	return c.prepareInput(ctx, "prepare-queue-input", input, output)
}

// EnsurePackSession calls retained session creation only for a new tag route.
// Go has no owner for workspace provisioning or initial session metadata.
func (c *Client) EnsurePackSession(ctx context.Context, user, session, title string) error {
	var result struct {
		SessionID string `json:"session_id"`
	}
	return c.prepareInput(ctx, "ensure-pack-session", map[string]string{"user_id": user, "session_id": session, "title": title}, &result)
}

func (c *Client) PrepareChatInput(ctx context.Context, input, output any) error {
	return c.prepareInput(ctx, "prepare-chat-input", input, output)
}

func (c *Client) prepareInput(ctx context.Context, path string, input, output any) error {
	prepareCtx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	return c.post(prepareCtx, "/internal/runner/"+path, input, output)
}
