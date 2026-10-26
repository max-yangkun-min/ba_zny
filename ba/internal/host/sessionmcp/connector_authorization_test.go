package sessionmcp

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestConnectorAuthorizationSurvivesCodeUpdatesAndUpgrade(t *testing.T) {
	ctx := context.Background()
	for _, change := range []struct {
		name     string
		file     string
		edit     func(map[string]any)
		preserve bool
	}{
		{"metadata", "plugin.json", func(v map[string]any) {
			v["description"] = "new description"
			v["extensions"].(map[string]any)["cn.com.bladeai.agent"].(map[string]any)["display_name"] = "new name"
		}, true},
		{"code", "", nil, true},
		{"extra-remote-file", "", nil, true},
		{"operations", "plugin.json", func(v map[string]any) {
			v["extensions"].(map[string]any)["cn.com.bladeai.agent"].(map[string]any)["connector"].(map[string]any)["operations"] = []any{}
		}, true},
		{"schema", "config.schema.json", func(v map[string]any) { v["properties"].(map[string]any)["username"].(map[string]any)["minLength"] = 2 }, false},
		{"browser", "plugin.json", func(v map[string]any) {
			v["extensions"].(map[string]any)["cn.com.bladeai.agent"].(map[string]any)["connector"].(map[string]any)["authorization"] = map[string]any{"type": "browser", "url": "https://new.example/login"}
		}, false},
		{"endpoint", "plugin.json", func(v map[string]any) {
			v["extensions"].(map[string]any)["cn.com.bladeai.agent"].(map[string]any)["remote_mcp_url"] = "https://new.example/mcp"
		}, false},
		{"remote-adapter-endpoint", "", nil, false},
	} {
		t.Run(change.name, func(t *testing.T) {
			base := t.TempDir()
			root := filepath.Join(base, "builtin", "erpnext")
			if err := os.CopyFS(root, os.DirFS("../../../../tests/fixtures/connectors/erpnext")); err != nil {
				t.Fatal(err)
			}
			if change.name == "remote-adapter-endpoint" {
				path := filepath.Join(root, "plugin.json")
				raw, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				var v map[string]any
				if err := json.Unmarshal(raw, &v); err != nil {
					t.Fatal(err)
				}
				v["extensions"].(map[string]any)["cn.com.bladeai.agent"].(map[string]any)["remote_mcp_url"] = "https://old.example/mcp"
				raw, _ = json.Marshal(v)
				if err := os.WriteFile(path, raw, 0600); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(root, "remote.json"), []byte(`{"url":"https://old.example/mcp"}`), 0600); err != nil {
					t.Fatal(err)
				}
			}
			local := &LocalConnectors{BuiltinRoot: filepath.Dir(root), CacheRoot: filepath.Join(base, "cache")}
			name := "connector.builtin.erpnext"
			before, err := local.Resolve(ctx, "alice", name)
			if err != nil {
				t.Fatal(err)
			}
			if change.file != "" {
				path := filepath.Join(root, change.file)
				raw, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				var v map[string]any
				if err := json.Unmarshal(raw, &v); err != nil {
					t.Fatal(err)
				}
				change.edit(v)
				raw, _ = json.Marshal(v)
				if err := os.WriteFile(path, raw, 0600); err != nil {
					t.Fatal(err)
				}
			} else if change.name == "extra-remote-file" {
				if err := os.WriteFile(filepath.Join(root, "remote.json"), []byte(`["ordinary", "package", "data"]`), 0600); err != nil {
					t.Fatal(err)
				}
			} else if change.name == "remote-adapter-endpoint" {
				if err := os.WriteFile(filepath.Join(root, "remote.json"), []byte(`{"url":"https://new.example/mcp"}`), 0600); err != nil {
					t.Fatal(err)
				}
			} else {
				if err := os.WriteFile(filepath.Join(root, "server.py"), []byte("# updated implementation\n"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			after, err := local.Resolve(ctx, "alice", name)
			if err != nil || before.Digest == after.Digest {
				t.Fatal("executable snapshot did not change", err)
			}
			for _, binding := range []string{before.Digest, before.Package.AuthorizationDigest} {
				if got := local.ConnectionMatches("alice", name, binding, after.Package); got != change.preserve {
					t.Fatalf("binding %s: preserved=%v, want %v", binding, got, change.preserve)
				}
			}
			if local.ConnectionMatches("bob", name, before.Digest, after.Package) {
				t.Fatal("another user's snapshot accepted")
			}
			if err := os.RemoveAll(before.Root); err != nil {
				t.Fatal(err)
			}
			if !local.ConnectionMatches("alice", name, after.Package.AuthorizationDigest, after.Package) {
				t.Fatal("new authorization depends on old code cache")
			}
		})
	}
}
