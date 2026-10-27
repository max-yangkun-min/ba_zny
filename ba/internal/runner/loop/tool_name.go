package loop

import "strings"

// resolveToolName preserves exact registrations, including frozen run snapshots.
// Some models replace hyphens in MCP wire names with underscores. Accept that
// spelling only when it identifies one registered MCP tool, never a new source
// or a builtin/control tool. Keep the original runtime name for authorization.
func resolveToolName(registered map[string]string, wire string) string {
	if runtime, exists := registered[wire]; exists {
		return runtime
	}
	if !strings.HasPrefix(wire, "mcp_") {
		return ""
	}
	normalized := strings.ReplaceAll(wire, "-", "_")
	match := ""
	for name, runtime := range registered {
		if !strings.HasPrefix(name, "mcp_") || !strings.HasPrefix(runtime, "mcp_") || strings.ReplaceAll(name, "-", "_") != normalized {
			continue
		}
		if match != "" {
			return "" // A normalization collision must not choose a tool by map order.
		}
		match = runtime
	}
	return match
}
