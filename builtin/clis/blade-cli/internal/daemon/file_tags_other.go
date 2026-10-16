//go:build !linux

package daemon

func setFileTags(string, []string) error { return nil }
