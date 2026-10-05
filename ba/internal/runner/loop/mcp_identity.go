package loop

// MCP presentation comes from the authorized Go dispatcher, never shell text,
// result JSON or transport/authentication fields in a source descriptor.
type mcpIdentity struct {
	ServerID    string `json:"server_id"`
	ToolName    string `json:"tool_name"`
	DisplayName string `json:"display_name"`
}

// Only a typed identity produced by the Go dispatcher is accepted.
// Raw model blocks and tool-result maps cannot supply this presentation data.
func annotateMCPResultIdentity(message map[string]any, identity mcpIdentity) {
	message["_mcp_identity"] = identity
	message["display_name"] = identity.DisplayName
}
