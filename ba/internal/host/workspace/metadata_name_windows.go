//go:build windows

package workspace

import "strings"

func isProtectedMetadataName(name string) bool {
	// Windows paths are case-insensitive, so `.BLADE` addresses the same
	// protected metadata directory as `.blade`. Win32 also ignores trailing
	// spaces and periods in ordinary path components.
	return strings.EqualFold(strings.TrimRight(name, " ."), ".blade")
}
