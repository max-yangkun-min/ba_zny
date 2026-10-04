package loop

import "encoding/json"

// MCP presentation comes from the frozen session catalog, never shell text,
// result JSON or transport/authentication fields in a source descriptor.
type mcpIdentity struct {
	ServerID    string `json:"server_id"`
	ToolName    string `json:"tool_name"`
	DisplayName string `json:"display_name"`
}

type mcpIdentities map[string]mcpIdentity

func catalogMCPIdentities(snapshot json.RawMessage) mcpIdentities {
	var catalog struct {
		Sources []struct {
			ID string `json:"id"`
		} `json:"sources"`
		Catalogs map[string]struct {
			Tools []struct {
				Name  string `json:"name"`
				Title string `json:"title"`
			} `json:"tools"`
		} `json:"catalogs"`
		AllowedTools  []string `json:"allowed_tools"`
		ExcludedTools []string `json:"excluded_tools"`
	}
	identities := mcpIdentities{}
	if json.Unmarshal(snapshot, &catalog) != nil {
		return identities
	}
	allowed := map[string]bool{}
	for _, name := range catalog.AllowedTools {
		allowed[name] = true
	}
	excluded := map[string]bool{}
	for _, name := range catalog.ExcludedTools {
		excluded[name] = true
	}
	for _, source := range catalog.Sources {
		if source.ID == "" {
			continue
		}
		for _, tool := range catalog.Catalogs[source.ID].Tools {
			if tool.Name == "" {
				continue
			}
			runtimeName := "mcp_" + source.ID + ":" + tool.Name
			if excluded[runtimeName] || (catalog.AllowedTools != nil && !allowed[runtimeName]) {
				continue
			}
			display := tool.Title
			if display == "" {
				display = tool.Name
			}
			identities[runtimeName] = mcpIdentity{source.ID, tool.Name, display}
		}
	}
	return identities
}

func (identities mcpIdentities) invocation(name string, arguments map[string]any) (mcpIdentity, bool) {
	if name == "mcp_lazy:call_tool" {
		key, _ := arguments["name"].(string)
		identity, ok := identities["mcp_"+key]
		return identity, ok
	}
	identity, ok := identities[name]
	return identity, ok
}

func (identities mcpIdentities) annotateAssistant(message map[string]any, names map[string]string) {
	calls, _ := message["tool_calls"].([]any)
	for _, raw := range calls {
		call, _ := raw.(map[string]any)
		function, _ := call["function"].(map[string]any)
		name, _ := function["name"].(string)
		arguments, _ := function["arguments"].(string)
		var args map[string]any
		_ = json.Unmarshal([]byte(arguments), &args)
		if identity, ok := identities.invocation(names[name], args); ok {
			call["display_name"] = identity.DisplayName
			call["mcp_identity"] = identity
		}
	}
}

func (identities mcpIdentities) annotateResult(message map[string]any, name string, arguments map[string]any) {
	if identity, ok := identities.invocation(name, arguments); ok {
		annotateMCPResultIdentity(message, identity)
	}
}

// Only a typed identity produced by the frozen-catalog annotator is accepted.
// Raw model blocks and tool-result maps cannot supply this presentation data.
func annotateMCPResultIdentity(message map[string]any, identity mcpIdentity) {
	message["_mcp_identity"] = identity
	message["display_name"] = identity.DisplayName
}
