package lazytools

import "strings"

// EagerNames maps canonical tool IDs to functions actually present in the
// execution's tool list. Source policy alone cannot account for budget overflow.
func EagerNames(active map[string]string) map[string]string {
	names := make(map[string]string)
	for name, runtime := range active {
		if !strings.HasPrefix(runtime, "mcp_") {
			continue
		}
		source, tool, ok := strings.Cut(strings.TrimPrefix(runtime, "mcp_"), ":")
		if ok && source != "" && tool != "" {
			names[ID("session:"+source, tool)] = name
		}
	}
	return names
}
