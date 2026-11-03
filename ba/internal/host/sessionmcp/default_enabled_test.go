package sessionmcp

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestPackageDefaultEnabledRequiresBoolean(t *testing.T) {
	for _, value := range []any{true, false, nil, "true", 1} {
		root := t.TempDir()
		raw, _ := json.Marshal(map[string]any{"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": "demo", "extensions": map[string]any{"cn.com.bladeai.agent": map[string]any{"default_enabled": value}}})
		if err := os.WriteFile(filepath.Join(root, "plugin.json"), raw, 0600); err != nil {
			t.Fatal(err)
		}
		pkg, err := LoadPackage(root, "demo")
		if err != nil {
			t.Fatal(err)
		}
		want, _ := value.(bool)
		if pkg.DefaultEnabled != want {
			t.Fatalf("%v: got %v", value, pkg.DefaultEnabled)
		}
	}
}
