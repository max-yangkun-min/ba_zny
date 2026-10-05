package sessionmcp

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestPackageIsOfflineAndBadServerDoesNotHideValidServer(t *testing.T) {
	root := t.TempDir()
	save := func(name string, value any) {
		t.Helper()
		raw, _ := json.Marshal(value)
		if err := os.WriteFile(filepath.Join(root, name), raw, 0600); err != nil {
			t.Fatal(err)
		}
	}
	save("plugin.json", map[string]any{"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": "crm", "description": "Find customers", "extensions": map[string]any{"unknown.example": map[string]any{"hosted_servers": map[string]any{"external": map[string]any{"command": "server"}}}}})
	save("mcp.json", map[string]any{"$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", "mcpServers": map[string]any{
		"external": map[string]any{"type": "streamable-http", "url": "https://example.com/mcp"},
		"invalid":  map[string]any{"type": "stdio", "command": "./escape"},
	}})
	outside := filepath.Join(t.TempDir(), "program")
	if err := os.WriteFile(outside, []byte("program"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "escape")); err != nil {
		t.Fatal(err)
	}
	pkg, err := LoadPackage(root, "crm")
	if err != nil {
		t.Fatal(err)
	}
	if len(pkg.Servers) != 1 || pkg.Servers["external"].Hosted != nil || pkg.Errors["invalid"] == "" {
		t.Fatalf("invalid isolation or unknown extension handling: %+v", pkg)
	}
	if _, err = LoadPackage(root, "another"); err == nil {
		t.Fatal("package identity mismatch")
	}
}
