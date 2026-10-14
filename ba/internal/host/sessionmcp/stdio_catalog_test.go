package sessionmcp

import (
	"context"
	"database/sql"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"os"
	"path/filepath"
	"testing"
)

type missingCatalogConfig struct{}

func (missingCatalogConfig) Load(context.Context, string, string, string, string) (Configuration, error) {
	return Configuration{Status: "required"}, nil
}
func (missingCatalogConfig) Expire(context.Context, string, string, string, int64) error { return nil }

func TestInstalledStdioCatalogSurvivesMissingConfigRestartAndRejectsStaleVersions(t *testing.T) {
	ctx := context.Background()
	database, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	for _, query := range []string{
		`CREATE TABLE users(id TEXT,org_id TEXT)`, `CREATE TABLE sessions(id TEXT,user_id TEXT,plugin_selection TEXT)`,
		`CREATE TABLE session_runtime(session_id TEXT,runtime_type TEXT)`,
		`CREATE TABLE plugin_installation(org_id TEXT,owner_id TEXT,plugin_id TEXT,digest TEXT,package_root TEXT,PRIMARY KEY(org_id,owner_id,plugin_id))`,
		`INSERT INTO users VALUES('alice','org')`, `INSERT INTO sessions VALUES('one','alice','["demo"]')`,
		`INSERT INTO session_runtime VALUES('one','sandbox')`,
	} {
		if _, err := database.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	root := filepath.Join(t.TempDir(), "package")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		"plugin.json": `{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json","name":"demo"}`,
		"mcp.json":    `{"$schema":"https://agent-plugins.org/schemas/1.0.0/mcp.schema.json","mcpServers":{"local":{"type":"stdio","command":"python3"}}}`,
	} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := database.Exec(`INSERT INTO plugin_installation VALUES('org','alice','demo','v1',?)`, root); err != nil {
		t.Fatal(err)
	}
	store := &Store{DB: database, Workspace: t.TempDir(), Config: missingCatalogConfig{}}
	connects := 0
	dispatcher := NewDispatcher(store, func(ctx context.Context, _ Identity, admitted Admission) (*mcp.ClientSession, error) {
		connects++
		if len(admitted.Credentials) != 0 || len(admitted.Environment) != 0 {
			t.Fatal("schema discovery consumed user config")
		}
		server := mcp.NewServer(&mcp.Implementation{Name: "schema", Version: "1"}, nil)
		mcp.AddTool(server, &mcp.Tool{Name: "echo"}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
			return &mcp.CallToolResult{}, nil, nil
		})
		left, right := mcp.NewInMemoryTransports()
		session, err := server.Connect(ctx, left, nil)
		if err != nil {
			return nil, err
		}
		t.Cleanup(func() { session.Close() })
		return mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, right, nil)
	})
	defer dispatcher.Close()
	id := Identity{"alice", "one"}
	before, err := dispatcher.SearchCatalog(ctx, id)
	if err != nil || connects != 0 || len(before) != 1 || before[0].Status == "可用" {
		t.Fatalf("missing catalog started stdio: %+v %d %v", before, connects, err)
	}
	if err := dispatcher.PreparePluginCatalog(ctx, id, "demo"); err != nil {
		t.Fatal(err)
	}
	if err := dispatcher.PreparePluginCatalog(ctx, id, "demo"); err != nil {
		t.Fatal(err)
	}
	if connects != 1 {
		t.Fatalf("repeat installation started %d processes", connects)
	}
	restarted := NewDispatcher(&Store{DB: database, Workspace: store.Workspace, Config: missingCatalogConfig{}}, func(context.Context, Identity, Admission) (*mcp.ClientSession, error) {
		t.Fatal("search started stdio after restart")
		return nil, nil
	})
	defer restarted.Close()
	catalog, err := restarted.SearchCatalog(ctx, id)
	if err != nil || len(catalog) != 1 || len(catalog[0].Tools) != 1 || catalog[0].Tools[0].InputSchema == nil {
		t.Fatalf("catalog unavailable without config: %+v %v", catalog, err)
	}
	if _, err := store.Admit(ctx, id, "plugin:demo/local", AgentPurpose); err == nil {
		t.Fatal("catalog bypassed execution configuration gate")
	}
	if _, err := database.Exec(`UPDATE plugin_installation SET digest='v2'`); err != nil {
		t.Fatal(err)
	}
	catalog, err = restarted.SearchCatalog(ctx, id)
	if err != nil || len(catalog[0].Tools) != 0 {
		t.Fatalf("upgrade reused old schema: %+v %v", catalog, err)
	}
	if _, err := store.Admit(ctx, Identity{"bob", "one"}, "plugin:demo/local", CatalogPurpose); err == nil {
		t.Fatal("catalog bypassed session ownership")
	}
}
