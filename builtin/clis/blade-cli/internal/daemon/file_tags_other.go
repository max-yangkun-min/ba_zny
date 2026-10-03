//go:build !linux

package daemon

// File tags are an existing Linux sandbox feature, not a native-daemon feature.
func setFileTags(string, []string) error { return nil }
