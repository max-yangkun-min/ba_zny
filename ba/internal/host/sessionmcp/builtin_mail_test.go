package sessionmcp

import (
	"context"
	"os"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
)

func TestBuiltinMailConnectorsUseManagedBusinessOperations(t *testing.T) {
	home := t.TempDir()
	catalog := &LocalConnectors{BuiltinRoot: "../../../../builtin/connectors", CacheRoot: t.TempDir(), UserHome: func(context.Context, string) (string, error) { return home, nil }}
	items, err := catalog.List(context.Background(), "alice")
	if err != nil {
		t.Fatal(err)
	}
	found := map[string]bool{}
	for _, item := range items {
		if item.Name != "connector.builtin.qq-mail" && item.Name != "connector.builtin.netease-mail" {
			continue
		}
		found[item.Name] = true
		pkg := item.Package
		if pkg.Connector == nil || len(pkg.Connector.Operations) != 11 || len(pkg.Errors) != 0 {
			t.Fatalf("invalid mail connector: %+v", pkg)
		}
		if len(pkg.Connector.tools("mail", ConnectionPurpose)) != 3 || len(pkg.Connector.tools("mail", AgentPurpose)) != 11 {
			t.Fatal("lifecycle leaked or tools missing")
		}
		if pkg.Servers["mail"].Type != "streamable-http" || pkg.Servers["mail"].URL != "http://127.0.0.1:5130/mcp/mail" || pkg.Connector.Authorization.Type != "managed" {
			t.Fatal("邮箱必须由部署绑定的 SW 托管")
		}
		contract, err := pluginconfig.LoadConnectorContract(item.Root)
		if err != nil {
			t.Fatal(err)
		}
		if contract != nil {
			t.Fatalf("邮箱不应在 BA 收集凭据: %+v", contract)
		}
		entries, err := os.ReadDir(item.Root)
		if err != nil || len(entries) != 3 || pkg.Guide == nil {
			t.Fatal("品牌包只保留声明与说明书", entries, err)
		}

	}
	if len(found) != 2 {
		t.Fatalf("missing built-in mail connectors: %+v", items)
	}
}
