package sessionmcp

import "time"

// RequestTimeout keeps metadata queries short while execution and inspection
// allow the shared stdio connector to prepare a cold sandbox.
func RequestTimeout(operation string) time.Duration {
	switch operation {
	case "list", "catalog-context", "search-catalog", "session-tools":
		return 25 * time.Second
	default:
		return 150 * time.Second
	}
}
