package serverapi

import "context"

// GenerateFinalization is used by the server's unregistered finalization
// worker. Model work can span several queries, so the caller owns cancellation
// rather than the ordinary tool query's 15-second timeout. It writes no effects.
func (c *Client) GenerateFinalization(ctx context.Context, input, output any) error {
	return c.post(ctx, "/internal/runner/finalization/generate", input, output)
}
