package loop

import (
	"reflect"
	"testing"
)

func TestWorkspaceMetadataOnlyUsesExplicitRelativePaths(t *testing.T) {
	for _, tc := range []struct {
		name     string
		metadata map[string]any
		want     any
	}{
		{"relative file", map[string]any{"workspace_changed": true, "path": "/workspace/docs/a.md", "changed_paths": []string{"docs/a.md"}}, []string{"docs/a.md"}},
		{"outside file", map[string]any{"workspace_changed": true, "path": "/tmp/a.md"}, nil},
		{"ordinary metadata", map[string]any{"path": "/workspace/a.md"}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			message := map[string]any{}
			applyWorkspaceMetadata(message, tc.metadata)
			if !reflect.DeepEqual(message["_changed_paths"], tc.want) {
				t.Fatalf("message=%v", message)
			}
			if message["_workspace_changed"] != tc.metadata["workspace_changed"] {
				t.Fatalf("workspace refresh missing: %v", message)
			}
		})
	}
}
