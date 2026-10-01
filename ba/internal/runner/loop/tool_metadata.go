package loop

// File changes are presentation metadata on the committed tool result. They
// never select a new working directory (workspace_change is the CD protocol).
func applyWorkspaceMetadata(message, metadata map[string]any) {
	if message["_error"] == true || metadata["workspace_changed"] != true {
		return
	}
	message["_workspace_changed"] = true
	if paths, ok := metadata["changed_paths"]; ok {
		message["_changed_paths"] = paths
	}
	if artifact, ok := metadata["artifact"].(map[string]any); ok {
		message["_artifact"] = artifact
	}
}
