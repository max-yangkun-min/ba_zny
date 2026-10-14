package serverapi

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/platformtools"
)

func (c *Client) PlatformAPI(ctx context.Context, lookup Lookup, token string, request platformtools.APIRequest) (json.RawMessage, error) {
	if c.pluginURL == "" || token == "" {
		return nil, errors.New("平台调用凭据暂不可用")
	}
	if !platformtools.AllowedAPI(request.Method, request.Path) {
		return nil, errors.New("不支持的平台操作")
	}
	request.SessionID, request.UserID, request.Token = lookup.SessionID, lookup.UserID, token
	gateway := *c
	gateway.baseURL = c.pluginURL
	callCtx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	var result platformtools.APIResponse
	if err := gateway.post(callCtx, "/api/internal/runner/platform-api", request, &result); err != nil {
		return nil, errors.New("平台连接中断，结果未知；请先检查状态再决定是否重试")
	}
	result.Body = json.RawMessage(redactCredential(string(result.Body), token))
	if result.Status < 200 || result.Status >= 300 {
		return nil, &StatusError{Path: request.Path, Code: result.Status, Body: string(result.Body)}
	}
	return result.Body, nil
}
