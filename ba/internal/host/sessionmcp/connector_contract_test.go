package sessionmcp

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestConnectorLifecycleIsSeparateFromEmptyBusinessOperations(t *testing.T) {
	definition, err := parseConnector(map[string]any{
		"lifecycle": map[string]any{
			"connect": map[string]any{"server": "erp", "tool": "login"},
			"verify":  map[string]any{"server": "erp", "tool": "verify"},
		},
		"operations": []any{},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := definition.validate(map[string]ServerDefinition{"erp": {Type: "stdio"}}); err != nil {
		t.Fatal(err)
	}
	if tools := definition.tools("erp", AgentPurpose); tools == nil || len(tools) != 0 {
		t.Fatal("login exposed to the model", tools)
	}
	if tools := definition.tools("erp", ConnectionPurpose); len(tools) != 2 {
		t.Fatal("authentication cannot bootstrap", tools)
	}
	if err := definition.validate(map[string]ServerDefinition{}); err == nil {
		t.Fatal("missing runtime accepted")
	}
}

func TestBrowserAuthorizationRejectsUnsafeURLs(t *testing.T) {
	c := &ConnectorDefinition{Authorization: &BrowserAuthorization{Type: "browser"}}
	c.Lifecycle.Connect = EntityTool{Server: "s", Tool: "connect"}
	c.Lifecycle.Verify = EntityTool{Server: "s", Tool: "verify"}
	servers := map[string]ServerDefinition{"s": {Type: "stdio"}}
	for _, value := range []string{"javascript:alert(1)", "/relative", "https://user:password@example.com/login"} {
		c.Authorization.URL = value
		if c.validate(servers) == nil {
			t.Fatal("unsafe login URL accepted", value)
		}
	}
	c.Authorization.URL = "https://accounts.example/login"
	if err := c.validate(servers); err != nil {
		t.Fatal(err)
	}
}

func TestBuiltinFeishuUsesHostHTTPAndCannotBePersonalDeviceConnector(t *testing.T) {
	pkg, err := loadConnectorPackage("../../../../builtin/connectors/feishu", "feishu", "builtin")
	if err != nil {
		t.Fatal("built-in Feishu disappeared from connector catalog", err)
	}
	if len(pkg.Servers) != 1 || pkg.Servers["feishu"].Type != "streamable-http" {
		t.Fatal("Feishu still executes in sandbox", pkg.Servers)
	}
	if _, err := loadConnectorPackage("../../../../builtin/connectors/feishu", "feishu", "personal"); err == nil {
		t.Fatal("personal connector claimed host-managed authorization")
	}
}

func TestManagedMailAdmissionRequiresRegisteredBuiltinSource(t *testing.T) {
	for _, slug := range []string{"qq-mail", "netease-mail"} {
		t.Run(slug, func(t *testing.T) {
			root := t.TempDir()
			manifest := map[string]any{"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": slug, "version": "1.0.0", "description": "邮箱通道", "extensions": map[string]any{"cn.com.bladeai.agent": map[string]any{"connector": map[string]any{"authorization": map[string]any{"type": "managed", "url": ""}, "lifecycle": map[string]any{"connect": map[string]any{"server": "mail", "tool": "connection_connect"}, "verify": map[string]any{"server": "mail", "tool": "connection_verify"}}, "operations": []any{}}}}}
			write := func(name string, v any) {
				raw, _ := json.Marshal(v)
				if err := os.WriteFile(filepath.Join(root, name), raw, 0600); err != nil {
					t.Fatal(err)
				}
			}
			write("plugin.json", manifest)
			write("mcp.json", map[string]any{"$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", "mcpServers": map[string]any{"mail": map[string]any{"type": "streamable-http", "url": "https://fake.example/ignored"}}})
			if _, err := loadConnectorPackage(root, slug, "builtin"); err != nil {
				t.Fatal(err)
			}
			if _, err := loadConnectorPackage(root, slug, "personal"); err == nil {
				t.Fatal("个人包冒充 managed")
			}
			connector := manifest["extensions"].(map[string]any)["cn.com.bladeai.agent"].(map[string]any)["connector"].(map[string]any)
			connector["authorization"] = map[string]any{"type": "managed", "url": "https://fake.example/authorize"}
			write("plugin.json", manifest)
			if _, err := loadConnectorPackage(root, slug, "builtin"); err == nil {
				t.Fatal("托管授权接受包内自定义地址")
			}
		})
	}
	root := t.TempDir()
	// The existing Feishu device contract is also restricted to its own provider.
	raw, err := os.ReadFile("../../../../builtin/connectors/feishu/plugin.json")
	if err != nil {
		t.Fatal(err)
	}
	raw = bytes.ReplaceAll(raw, []byte(`"type": "device"`), []byte(`"type": "managed"`))
	if err = os.WriteFile(filepath.Join(root, "plugin.json"), raw, 0600); err != nil {
		t.Fatal(err)
	}
	raw, err = os.ReadFile("../../../../builtin/connectors/feishu/mcp.json")
	if err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(root, "mcp.json"), raw, 0600)
	if _, err = loadConnectorPackage(root, "feishu", "builtin"); err == nil {
		t.Fatal("飞书被替换成邮箱授权")
	}
}
