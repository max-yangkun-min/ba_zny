package sessionmcp

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
)

func TestBuiltinMailConnectorsAreSelfContainedAndPersonallyConfigured(t *testing.T) {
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
		if pkg.Connector == nil || len(pkg.Connector.Operations) != 9 || len(pkg.Errors) != 0 {
			t.Fatalf("invalid mail connector: %+v", pkg)
		}
		if len(pkg.Connector.tools("mail", ConnectionPurpose)) != 3 || len(pkg.Connector.tools("mail", AgentPurpose)) != 9 {
			t.Fatal("lifecycle leaked or tools missing")
		}
		if pkg.Servers["mail"].Type != "stdio" || pkg.Servers["mail"].Command != "python3" {
			t.Fatal("mail must run in sandbox")
		}
		contract, err := pluginconfig.LoadConnectorContract(item.Root)
		if err != nil {
			t.Fatal(err)
		}
		if contract == nil || len(contract.Fields) != 2 || contract.Fields["authorization_code"].Scope != "personal" || !contract.Fields["authorization_code"].Secret || contract.Fields["email"].Scope != "personal" {
			t.Fatalf("credentials missing: %+v", contract)
		}
		if _, err := os.Stat(filepath.Join(item.Root, "server.py")); err != nil {
			t.Fatal(err)
		}
	}
	if len(found) != 2 {
		t.Fatalf("missing built-in mail connectors: %+v", items)
	}
}
