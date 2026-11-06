package server

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"testing"
	"time"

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
		sessionmcp.ConnectorRulesSchema,
		`CREATE TABLE connector_connection(owner_id TEXT,connector_id TEXT,org_id TEXT,package_digest TEXT,config_revision BIGINT,revision BIGINT,status TEXT,state_ciphertext TEXT,account_label TEXT,verified_at TEXT,PRIMARY KEY(owner_id,connector_id))`, `CREATE TABLE plugin_configuration(org_id TEXT,owner_id TEXT,plugin_id TEXT,scope TEXT,ciphertext TEXT,revision BIGINT,status TEXT)`,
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
	if _, err := db.Exec(`INSERT INTO users VALUES('a-unreadable','org')`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO plugin_installation VALUES('org','a-unreadable','demo','current',?)`, filepath.Join(root, "missing")); err != nil {
		t.Fatal(err)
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
	copyRoot := t.TempDir()
	for _, name := range []string{"plugin.json", "mcp.json"} {
		raw, err := os.ReadFile(filepath.Join(root, name))
		if err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(copyRoot, name)
		if err := os.WriteFile(path, raw, 0600); err != nil {
			t.Fatal(err)
		}
		stamp := time.Unix(1234, 0)
		if err := os.Chtimes(path, stamp, stamp); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Exec(`UPDATE plugin_installation SET package_root=? WHERE owner_id='member'`, copyRoot); err != nil {
		t.Fatal(err)
	}
	copied, err := h.desired(context.Background())
	if err != nil || len(copied) != 1 || pluginhost.Fingerprint(copied[0]) != pluginhost.Fingerprint(desired[0]) {
		t.Fatal("same package in a new session would restart the Host process", copied, err)
	}
	for _, query := range []string{
		`INSERT INTO users VALUES('member2','org'),('member3','org')`,
		`INSERT INTO plugin_installation SELECT org_id,'member2',plugin_id,digest,package_root FROM plugin_installation WHERE owner_id='member'`,
	} {
		if _, err := db.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	shared, err := h.desired(context.Background())
	if err != nil || len(shared) != 1 || pluginhost.Fingerprint(shared[0]) != pluginhost.Fingerprint(desired[0]) {
		t.Fatal("another member would change the shared Host process", shared, err)
	}
	if _, err := db.Exec(`INSERT INTO plugin_installation VALUES('org','member3','demo','next',?)`, copyRoot); err != nil {
		t.Fatal(err)
	}
	conflicted, err := h.desired(context.Background())
	if err != nil || len(conflicted) != 1 || conflicted[0].Reason != "组织内插件版本不一致，请先统一版本" {
		t.Fatal("duplicate installations hid a later version conflict", conflicted, err)
	}
	if _, err := db.Exec(`UPDATE plugin_installation SET package_root=NULL`); err != nil {
		t.Fatal(err)
	}
	unprepared, err := h.desired(context.Background())
	if err != nil || len(unprepared) != 1 || unprepared[0].Reason != "组织内插件版本不一致，请先统一版本" || unprepared[0].ArchiveSHA != "" {
		t.Fatal("unprepared package hid version conflict", unprepared, err)
	}

}
