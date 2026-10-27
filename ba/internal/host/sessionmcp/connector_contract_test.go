package sessionmcp

import "testing"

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
