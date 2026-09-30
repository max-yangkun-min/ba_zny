package serverapi

import (
	"context"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

type StartTransition struct {
	FromMode  string           `json:"from_mode"`
	ToMode    string           `json:"to_mode"`
	BranchTip string           `json:"branch_tip"`
	Records   []sessions.Entry `json:"records"`
}

func (c *Client) PreviewStartTransition(ctx context.Context, lookup Lookup) (StartTransition, error) {
	var result StartTransition
	err := c.post(ctx, "/internal/runner/start-transition-preview", lookup, &result)
	return result, err
}
func (c *Client) CommitStartFiles(ctx context.Context, lookup Lookup) error {
	var result map[string]any
	return c.post(ctx, "/internal/runner/start-transition-files", lookup, &result)
}
