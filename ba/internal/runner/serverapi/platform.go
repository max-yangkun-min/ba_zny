package serverapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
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
func installPlatformDefinitions(mode string, tools *[]json.RawMessage, names *map[string]string) {
	if mode != "executing" {
		return
	}
	if *names == nil {
		*names = map[string]string{}
	}
	defs := []map[string]any{
		{"name": "platform_inspect", "description": "Read schemas for a platform capability domain from platform_catalog. Inspect once, then use platform_run.", "parameters": map[string]any{"type": "object", "properties": map[string]any{"domain": map[string]any{"type": "string"}}, "required": []string{"domain"}, "additionalProperties": false}},
		{"name": "platform_run", "description": "Call a platform tool using an inspected schema. Current user and session are supplied by the platform. No Bash or CLI is needed.", "parameters": map[string]any{"type": "object", "properties": map[string]any{"domain": map[string]any{"type": "string"}, "tool": map[string]any{"type": "string"}, "arguments": map[string]any{"type": "object"}}, "required": []string{"domain", "tool", "arguments"}, "additionalProperties": false}},
	}
	for _, def := range defs {
		raw, _ := json.Marshal(map[string]any{"type": "function", "function": def})
		*tools = append(*tools, raw)
		name := def["name"].(string)
		(*names)[name] = "platform:" + name[len("platform_"):]
	}
}
func platformAtom() Atom {
	content, _ := json.Marshal(platformtools.Summary())
	digest := sha256.Sum256(content)
	return Atom{Name: "platform_catalog", Order: 54, Status: "present", UpdateFormat: "snapshot", InjectionPolicy: "refresh", Value: &ContextValue{Content: "Platform capability domains and tool names. Use platform_inspect for schemas, then platform_run (no CLI):\n" + string(content), Source: map[string]any{"kind": "runtime-context", "key": "platform_catalog", "form": "diff", "version": hex.EncodeToString(digest[:])}, Display: map[string]any{"title": "平台能力"}}}
}
