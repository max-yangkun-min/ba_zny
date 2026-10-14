package sessionmcp

import (
	"context"
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	_ "modernc.org/sqlite"
)

func TestCurrentSessionOwnershipCredentialRotationAndRevocation(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, query := range []string{
		`CREATE TABLE users(id TEXT,org_id TEXT)`, `CREATE TABLE sessions(id TEXT,user_id TEXT,plugin_selection TEXT,disable_tools_json TEXT)`,
		`INSERT INTO users VALUES('alice','company'),('bob','company')`, `INSERT INTO sessions VALUES('one','alice','[]',NULL),('two','bob','[]',NULL)`,
	} {
		if _, err = db.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	workspace := t.TempDir()
	directory := filepath.Join(workspace, ".resource-meta", "one")
	if err = os.MkdirAll(directory, 0700); err != nil {
		t.Fatal(err)
	}
	save := func(name string, value any) {
		t.Helper()
		raw, _ := json.Marshal(value)
		if err := os.WriteFile(filepath.Join(directory, name), raw, 0600); err != nil {
			t.Fatal(err)
		}
	}
	save("mcp-sources.json", []map[string]any{{"id": "crm", "url": "https://example.com/mcp", "description": "Find customers", "include_tools": []string{"search"}}})
	save("mcp-tool-catalog.json", map[string]any{"crm": map[string]any{"tools": []map[string]any{{"name": "search"}, {"name": "hidden"}}}})
	save("mcp-credentials.json", map[string]any{"crm": "secret-one"})
	store := &Store{DB: db, Workspace: workspace}
	ctx := context.Background()
	alice := Identity{"alice", "one"}
	first, err := store.Admit(ctx, alice, "session:crm", AgentPurpose)
	if err != nil || first.BearerToken != "secret-one" {
		t.Fatalf("admit: %+v %v", first, err)
	}
	if len(first.IncludeTools) != 1 || first.IncludeTools[0] != "search" {
		t.Fatal("session tool policy lost")
	}
	for _, id := range []Identity{{"bob", "one"}, {"alice", "two"}} {
		if _, err = store.Admit(ctx, id, "session:crm", AgentPurpose); err == nil {
			t.Fatal("cross-user dispatch allowed")
		}
	}
	if _, err = store.Admit(ctx, alice, "https://example.com/mcp", AgentPurpose); err == nil {
		t.Fatal("arbitrary endpoint admitted")
	}
	// Local source metadata is independent of the eager tool snapshot.
	if err := os.WriteFile(filepath.Join(directory, "mcp-tool-catalog.json"), []byte("broken snapshot"), 0600); err != nil {
		t.Fatal(err)
	}
	entries, err := store.List(ctx, alice)
	raw, _ := json.Marshal(entries)
	if err != nil || string(raw) == "" {
		t.Fatal(err)
	}
	if string(raw) != `[{"id":"session:crm","description":"Find customers","status":"可用"}]` {
		t.Fatalf("unexpected public catalog: %s", raw)
	}
	save("mcp-credentials.json", map[string]any{"crm": "secret-two"})
	next, err := store.Admit(ctx, alice, "session:crm", WebPurpose)
	if err != nil || next.BearerToken != "secret-two" || next.CredentialRevision == first.CredentialRevision {
		t.Fatal("rotation not read on next invocation")
	}
	save("mcp-credentials.json", map[string]any{"crm": nil})
	if _, err = store.Admit(ctx, alice, "session:crm", AgentPurpose); err == nil {
		t.Fatal("revocation ignored")
	}
}

type fixedConfig struct{}

func (fixedConfig) Load(context.Context, string, string, string, string) (Configuration, error) {
	return Configuration{Status: "ready", GlobalRevision: 3, PersonalRevision: 7, Env: map[string]string{"ACCOUNT": "global"}, Credentials: map[string]any{"token": "private"}}, nil
}
func (fixedConfig) Expire(context.Context, string, string, string, int64) error { return nil }
func TestPluginDispatchReadsCurrentInstallationSelectionAndDigest(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, query := range []string{
		`CREATE TABLE users(id TEXT,org_id TEXT)`, `CREATE TABLE sessions(id TEXT,user_id TEXT,plugin_selection TEXT)`,
		`CREATE TABLE session_runtime(session_id TEXT,runtime_type TEXT)`,
		`CREATE TABLE plugin_installation(org_id TEXT,owner_id TEXT,plugin_id TEXT,digest TEXT,package_root TEXT,PRIMARY KEY(org_id,owner_id,plugin_id))`,
		`INSERT INTO users VALUES('alice','org-a'),('bob','org-b')`, `INSERT INTO sessions VALUES('one','alice','["crm"]'),('two','bob','["crm"]')`,
		`INSERT INTO session_runtime VALUES('one','sandbox'),('two','sandbox')`,
	} {
		if _, err = db.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	workspace := t.TempDir()
	root := filepath.Join(workspace, ".resource-meta", "one", "registry-cache", "plugins", "crm", "first")
	if err = os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	for name, value := range map[string]string{"plugin.json": `{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json","name":"crm","description":"Find customers"}`, "mcp.json": `{"$schema":"https://agent-plugins.org/schemas/1.0.0/mcp.schema.json","mcpServers":{"customers":{"type":"streamable-http","url":"https://example.com/mcp"}}}`} {
		if err = os.WriteFile(filepath.Join(root, name), []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	store := &Store{DB: db, Workspace: workspace, Config: fixedConfig{}}
	ctx := context.Background()
	id := Identity{"alice", "one"}
	if err = store.PublishInstalled(ctx, "one", []InstalledPackage{{Name: "crm", Digest: "first"}}); err != nil {
		t.Fatal(err)
	}
	if err = store.PublishPackage(ctx, "one", "crm", "first", root); err != nil {
		t.Fatal(err)
	}
	admitted, err := store.Admit(ctx, id, "plugin:crm/customers", AgentPurpose)
	if err != nil || admitted.Revision != "3" || admitted.CredentialRevision != "7" || admitted.Credentials["token"] != "private" {
		t.Fatalf("current config lost: %+v %v", admitted, err)
	}
	if _, err = store.Admit(ctx, Identity{"bob", "two"}, "plugin:crm/customers", AgentPurpose); err == nil {
		t.Fatal("another user's installation was reused")
	}

	catalog, err := store.List(ctx, Identity{"alice", "user:alice"})
	if err != nil || len(catalog) != 1 || catalog[0].ID != admitted.ID || catalog[0].Status != "可用" {
		t.Fatalf("user catalog: %+v %v", catalog, err)
	}

	db.Exec(`UPDATE users SET org_id=NULL WHERE id='alice'`)
	if err := store.PublishInstalled(ctx, "one", []InstalledPackage{{Name: "crm", Digest: "first"}}); err != nil {
		t.Fatal(err)
	}
	if err := store.PublishPackage(ctx, "one", "crm", "first", root); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Admit(ctx, id, "plugin:crm/customers", AgentPurpose); err != nil {
		t.Fatal("unassigned user plugin blocked:", err)
	}
	catalog, err = store.List(ctx, Identity{"alice", "user:alice"})
	if err != nil || len(catalog) != 1 || catalog[0].ID != admitted.ID || catalog[0].Status != "可用" {
		t.Fatalf("user catalog did not read the next organization: %+v %v", catalog, err)
	}

	db.Exec(`UPDATE users SET org_id='org-a' WHERE id='alice'`)
	legacy := "mcp-6cd8bce8d7977f12655249e5"
	if source, err := store.ResolveAppSource(ctx, id, legacy); err != nil || source != admitted.ID {
		t.Fatalf("old App source: %s %v", source, err)
	}
	db.Exec(`UPDATE sessions SET plugin_selection='[]' WHERE id='one'`)
	if _, err = store.Admit(ctx, id, "plugin:crm/customers", AgentPurpose); err == nil {
		t.Fatal("stale selected source remained admitted")
	}
	if _, err := store.ResolveAppSource(ctx, id, legacy); err == nil {
		t.Fatal("old App bypassed current selection")
	}
	db.Exec(`UPDATE sessions SET plugin_selection='["crm"]' WHERE id='one'`)
	if err = store.PublishInstalled(ctx, "one", []InstalledPackage{{Name: "crm", Digest: "second"}}); err != nil {
		t.Fatal(err)
	}
	if _, err = store.Admit(ctx, id, "plugin:crm/customers", AgentPurpose); err == nil {
		t.Fatal("old package served as new digest before preparation")
	}
	if err = store.PublishPackage(ctx, "one", "crm", "first", root); err == nil {
		t.Fatal("old publication overwrote current installed digest")
	}
	if err = store.PublishInstalled(ctx, "one", nil); err != nil {
		t.Fatal(err)
	}
	if _, err = store.Admit(ctx, id, "plugin:crm/customers", AgentPurpose); err == nil {
		t.Fatal("uninstalled plugin remained callable")
	}
}
