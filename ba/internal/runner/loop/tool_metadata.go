package loop

// File changes refresh the tree. A permanent workspace selection additionally
// requires the record ID attached only after the server confirms its commit.
func applyWorkspaceMetadata(message, metadata map[string]any) {
	if message["_error"] == true || metadata["workspace_changed"] != true {
		return
	}
	message["_workspace_changed"] = true
	if id, ok := metadata["workspace_change_entry_id"].(string); ok && id != "" {
		message["_workspace_change_entry_id"] = id
		message["_workspace_change"] = metadata["workspace_change"]
	}
	if paths, ok := metadata["changed_paths"]; ok {
		message["_changed_paths"] = paths
	}
	if artifact, ok := metadata["artifact"].(map[string]any); ok {
		message["_artifact"] = artifact
	}
}
