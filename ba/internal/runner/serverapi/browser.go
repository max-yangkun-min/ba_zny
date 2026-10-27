package serverapi

import (
	"context"
	"time"
)

type BrowserHealResult struct {
	Healed   bool `json:"healed"`
	TimedOut bool `json:"timed_out"`
}

func (c *Client) BrowserHeal(ctx context.Context, lookup Lookup) (BrowserHealResult, error) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	var result BrowserHealResult
	err := c.post(ctx, "/internal/runner/browser-heal", map[string]string{"session_id": lookup.SessionID, "user_id": lookup.UserID}, &result)
	return result, err
}
