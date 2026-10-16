package loop

type mcpIdentity struct {
	ServerID    string `json:"server_id"`
	ToolName    string `json:"tool_name"`
	DisplayName string `json:"display_name"`
}

func annotateMCPResultIdentity(message map[string]any, identity mcpIdentity) {
	message["_mcp_identity"] = identity
	message["display_name"] = identity.DisplayName
}
