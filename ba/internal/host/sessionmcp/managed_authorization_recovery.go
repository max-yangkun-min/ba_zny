package sessionmcp

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const authorizationMeta = Namespace + "connector_authorizations"

// Only the managed authority can turn a local activation failure into a card.
func authorizationErrorResult(ctx context.Context, err error) *mcp.CallToolResult {
	var requirement interface{ ConnectorAuthorization() map[string]any }
	if !errors.As(err, &requirement) {
		return nil
	}
	result := &mcp.CallToolResult{IsError: true, StructuredContent: map[string]any{"ok": false, "error": map[string]any{"code": "CONNECTOR_AUTHORIZATION_REQUIRED", "message": err.Error()}}}
	attachAuthorization(ctx, result, requirement.ConnectorAuthorization())
	return result
}

func attachAuthorization(ctx context.Context, result *mcp.CallToolResult, requirement map[string]any) {
	call := InvocationFromContext(ctx)
	// Execution origin is owned by BA, never accepted from the remote tool.
	requirement["execution_id"], requirement["request_id"] = call.ExecutionID, call.RequestID
	requests := []map[string]any{requirement}
	if result.Meta == nil {
		result.Meta = mcp.Meta{}
	}
	result.Meta[authorizationMeta] = requests
	raw, _ := json.Marshal(result.StructuredContent)
	var body map[string]any
	if json.Unmarshal(raw, &body) != nil || body == nil {
		body = map[string]any{"ok": false}
	}
	body["connector_authorizations"] = requests
	result.StructuredContent = body
	encoded, _ := json.Marshal(body)
	result.Content = []mcp.Content{&mcp.TextContent{Text: string(encoded)}}
}

// Remote content alone is not authority. Bind the SW requirement to the
// currently admitted managed connection, application and actual invoked tool.
// Explicit partial results may additionally carry a concrete recovery.
func managedAuthorizationResult(ctx context.Context, result *mcp.CallToolResult, a Admission, tool string) {
	delete(result.Meta, authorizationMeta)
	if !a.ManagedArtifactFiles || a.PublicBinding == nil {
		return
	}
	raw, _ := json.Marshal(result.StructuredContent)
	var value struct {
		OK      bool   `json:"ok"`
		Outcome string `json:"outcome"`
		Data    struct {
			Authorization map[string]any `json:"authorization_required"`
		} `json:"data"`
		Error struct {
			Authorization map[string]any `json:"authorization_required"`
		} `json:"error"`
	}
	if json.Unmarshal(raw, &value) != nil {
		return
	}
	r := value.Error.Authorization
	if !result.IsError {
		// A managed partial result keeps completed work and may carry an
		// exact recovery for its failed portion, regardless of business domain.
		if !value.OK || value.Outcome != "partial" {
			return
		}
		r = value.Data.Authorization
	}
	if r == nil || r["connection_id"] != a.PublicBinding.ConnectionID || r["app_id"] != a.PublicBinding.AppID || r["operation"] != tool {
		return
	}
	if r["mode"] != "automatic" && r["mode"] != "manual" && r["mode"] != "enable" {
		return
	}
	if r["identity"] != "bot" && r["identity"] != "user" {
		return
	}
	var scopes struct {
		Capabilities []string `json:"capabilities"`
		Required     []string `json:"required_scopes"`
		Missing      []string `json:"scopes"`
	}
	encoded, _ := json.Marshal(r)
	if json.Unmarshal(encoded, &scopes) != nil || len(scopes.Capabilities) == 0 || len(scopes.Required) == 0 || (r["mode"] == "automatic" && len(scopes.Missing) == 0) {
		return
	}
	r["connector"] = a.Plugin
	attachAuthorization(ctx, result, r)
}
