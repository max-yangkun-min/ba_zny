package server

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/pluginhost"
)

func TestHostedDesiredRequiresCurrentNonemptyOrganization(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	for _, query := range []string{
		`CREATE TABLE users(id TEXT,org_id TEXT)`,
		`INSERT INTO users VALUES('member','org'),('unassigned',''),('moved','other')`,
		`CREATE TABLE plugin_installation(org_id TEXT,owner_id TEXT,plugin_id TEXT,digest TEXT,package_root TEXT)`,
		`CREATE TABLE plugin_configuration(org_id TEXT,owner_id TEXT,plugin_id TEXT,scope TEXT,ciphertext TEXT,revision BIGINT,status TEXT)`,
	} {
		if _, err = db.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	root := t.TempDir()
	for name, value := range map[string]string{
		"plugin.json": `{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json","name":"demo","description":"Shared service","extensions":{"cn.com.bladeai.agent":{"hosted_servers":{"service":{"command":"python3","args":["${PLUGIN_ROOT}/server.py"]}}}}}`,
		"mcp.json":    `{"$schema":"https://agent-plugins.org/schemas/1.0.0/mcp.schema.json","mcpServers":{"service":{"type":"streamable-http","url":"http://127.0.0.1:18741/mcp"}}}`,
	} {
		if err = os.WriteFile(filepath.Join(root, name), []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, row := range [][3]string{{"org", "member", "current"}, {"", "unassigned", "unassigned"}, {"org", "moved", "old"}, {"org", "missing", "deleted"}} {
		if _, err = db.Exec(`INSERT INTO plugin_installation VALUES(?,?,'demo',?,?)`, row[0], row[1], row[2], root); err != nil {
			t.Fatal(err)
		}
	}
	dir := t.TempDir()
	config, err := pluginconfig.New(context.Background(), db, filepath.Join(dir, "secrets"), filepath.Join(dir, "control"))
	if err != nil {
		t.Fatal(err)
	}
	h := &pluginHostGateway{store: &sessionmcp.Store{DB: db, Workspace: dir}, config: config, archives: map[string]hostedExport{}}
	desired, err := h.desired(context.Background())
	if err != nil || len(desired) != 1 {
		t.Fatalf("desired = %+v, %v", desired, err)
	}
	if desired[0].Key != pluginhost.Key("org", "demo") || desired[0].Digest != "current" || desired[0].Reason != "" {
		t.Fatalf("unverified membership exported: %+v", desired)
	}
}
