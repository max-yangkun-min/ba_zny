package serverapi

import (
	"context"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
)

// RecordLLMAttempt uses the caller's short best-effort deadline without retries.
func (c *Client) RecordLLMAttempt(ctx context.Context, attempt llm.Attempt) error {
	var accepted struct {
		Accepted bool `json:"accepted"`
	}
	return c.post(ctx, "/internal/runner/llm-attempt", attempt, &accepted)
}
