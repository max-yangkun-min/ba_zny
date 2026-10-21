package serverapi

import (
	"context"
	"time"
)

type ModelConfig struct {
	Selection  string     `json:"selection"`
	Provider   Provider   `json:"provider"`
	Credential Credential `json:"credential"`
}

func (c *Client) ModelChoice(ctx context.Context, lookup Lookup) (string, error) {
	gateway := *c
	gateway.baseURL = c.pluginURL
	callCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	var result struct {
		Model string `json:"model"`
	}
	err := gateway.post(callCtx, "/api/internal/runner/model-choice", map[string]string{"session_id": lookup.SessionID, "user_id": lookup.UserID}, &result)
	return result.Model, err
}

func (c *Client) ResolveModel(ctx context.Context, lookup Lookup) (ModelConfig, error) {
	var config ModelConfig
	err := c.call(ctx, "model-config", lookup, &config)
	return config, err
}

func (c *Client) SelectModel(ctx context.Context, input, output any) error {
	return c.call(ctx, "select-model", input, output)
}
