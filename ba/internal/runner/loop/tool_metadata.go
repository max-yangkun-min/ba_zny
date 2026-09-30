package loop

// File changes are presentation metadata on the committed tool result. They
// never select a new working directory (workspace_change is the CD protocol).
func applyWorkspaceMetadata(message, metadata map[string]any) {
	if metadata["workspace_changed"] != true {
		return
	}
	message["_workspace_changed"] = true
	if paths, ok := metadata["changed_paths"]; ok {
		message["_changed_paths"] = paths
	} else if path, ok := metadata["path"].(string); ok && path != "" {
		message["_changed_paths"] = []string{path}
	}
}
