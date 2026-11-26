package sessionmcp

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestFileOpenersIgnoreInvalidEntries(t *testing.T) {
	root := t.TempDir()
	good := map[string]any{"id": "proofread", "label": "公文校对", "extensions": []string{".docx"}, "server": "proof", "resource": "ui://proof/editor"}
	entries := []any{nil, 42, "bad"}
	for key, invalid := range map[string]any{"id": "UPPER", "label": "", "extensions": []string{".DOCX"}, "server": "missing", "resource": "https://example.com"} {
		bad := map[string]any{}
		for k, v := range good {
			bad[k] = v
		}
		bad[key] = invalid
		entries = append(entries, bad)
	}
	entries = append(entries, good, good)
	manifest := map[string]any{"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": "demo", "extensions": map[string]any{"cn.com.bladeai.agent": map[string]any{"file_openers": entries}}}
	mcp := map[string]any{"$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", "mcpServers": map[string]any{"proof": map[string]any{"type": "streamable-http", "url": "https://example.com/mcp"}}}
	for name, value := range map[string]any{"plugin.json": manifest, "mcp.json": mcp} {
		data, _ := json.Marshal(value)
		if err := os.WriteFile(filepath.Join(root, name), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	pkg, err := LoadPackage(root, "demo")
	if err != nil || len(pkg.FileOpeners) != 1 || pkg.FileOpeners[0].ID != "proofread" {
		t.Fatalf("%+v %v", pkg, err)
	}
	entries = nil
	for i := 0; i < 10; i++ {
		item := map[string]any{}
		for k, v := range good {
			item[k] = v
		}
		item["id"] = string(rune('a' + i))
		entries = append(entries, item)
	}
	if got := parseFileOpeners(entries, pkg.Servers); len(got) != 8 {
		t.Fatalf("limit: %+v", got)
	}
}

func TestResolveFileOpenerRequiresCurrentSelectionAndOwner(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, query := range []string{
		`CREATE TABLE users(id TEXT,org_id TEXT)`,
		`CREATE TABLE sessions(id TEXT,user_id TEXT,plugin_selection TEXT)`,
		`CREATE TABLE plugin_installation(org_id TEXT,owner_id TEXT,plugin_id TEXT,digest TEXT,package_root TEXT)`,
		`INSERT INTO users VALUES('alice','org')`,
		`INSERT INTO sessions VALUES('one','alice','[]')`,
	} {
		if _, err := db.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	store := &Store{DB: db}
	ctx := context.Background()
	id := Identity{"alice", "one"}
	if _, err := store.ResolveFileOpener(ctx, id, "demo", "proofread"); !errors.Is(err, ErrPluginNotEnabled) {
		t.Fatal(err)
	}
	if _, err := store.ResolveFileOpener(ctx, Identity{"bob", "one"}, "demo", "proofread"); err == nil {
		t.Fatal("wrong owner accepted")
	}
	root := t.TempDir()
	manifest := `{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json","name":"demo","extensions":{"cn.com.bladeai.agent":{"file_openers":[{"id":"proofread","label":"校对","extensions":[".txt"],"server":"proof","resource":"ui://proof/editor"}]}}}`
	servers := `{"$schema":"https://agent-plugins.org/schemas/1.0.0/mcp.schema.json","mcpServers":{"proof":{"type":"streamable-http","url":"https://example.com/mcp"}}}`
	for name, value := range map[string]string{"plugin.json": manifest, "mcp.json": servers} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Exec(`INSERT INTO plugin_installation VALUES('org','alice','demo','d1',?)`, root); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE sessions SET plugin_selection='["demo"]'`); err != nil {
		t.Fatal(err)
	}
	opener, err := store.ResolveFileOpener(ctx, id, "demo", "proofread")
	if err != nil || opener.Server != "proof" {
		t.Fatal(opener, err)
	}
	if _, err := store.ResolveFileOpener(ctx, id, "demo", "missing"); err == nil {
		t.Fatal("missing declaration accepted")
	}
	if _, err := db.Exec(`DELETE FROM plugin_installation`); err != nil {
		t.Fatal(err)
	}
	if _, err := store.ResolveFileOpener(ctx, id, "demo", "proofread"); err == nil {
		t.Fatal("removed installation accepted")
	}
}

func TestFileOpenerDefaultBoolean(t *testing.T) {
	servers := map[string]ServerDefinition{"proof": {}}
	for _, raw := range []string{`true`, `false`, `null`, `1`, `"true"`, `[]`, `{}`} {
		t.Run(raw, func(t *testing.T) {
			var entries []any
			err := json.Unmarshal([]byte(`[{"id":"edit","label":"校对","extensions":[".docx"],"server":"proof","resource":"ui://proof/editor","default":`+raw+`},{"id":"fallback","label":"预览","extensions":[".docx"],"server":"proof","resource":"ui://proof/editor"}]`), &entries)
			if err != nil {
				t.Fatal(err)
			}
			got := parseFileOpeners(entries, servers)
			if raw == "true" || raw == "false" {
				if len(got) != 2 || got[0].Default != (raw == "true") {
					t.Fatalf("%+v", got)
				}
			} else if len(got) != 1 || got[0].ID != "fallback" {
				t.Fatalf("%+v", got)
			}
		})
	}
}

func TestBuiltinProofreaderRequiresSelectionAndUsesBundledStdio(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	verifyProofreaderSelection(t, db, false)
}
func TestBuiltinProofreaderSelectionPostgres(t *testing.T) {
	verifyProofreaderSelection(t, openPostgresTestDB(t), true)
}
func verifyProofreaderSelection(t *testing.T, db *sql.DB, postgres bool) {
	t.Helper()
	packages, err := LoadBuiltinPackages("../../../../builtin/plugins")
	if err != nil {
		t.Fatal(err)
	}
	for _, query := range []string{
		"CREATE TABLE users(id TEXT,org_id TEXT)",
		"CREATE TABLE sessions(id TEXT,user_id TEXT,plugin_selection TEXT)",
		"CREATE TABLE plugin_installation(org_id TEXT,owner_id TEXT,plugin_id TEXT,digest TEXT,package_root TEXT)",
		"INSERT INTO users VALUES('alice','org')",
		"INSERT INTO sessions VALUES('owned','alice','[]')",
	} {
		if _, err := db.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	const name = "official-doc-proofread"
	s := &Store{DB: db, Postgres: postgres, BuiltinPackages: packages, Config: fixedConfig{}}
	id := Identity{"alice", "owned"}
	ctx := context.Background()
	account := Identity{"alice", "user:alice"}
	if _, err := s.Admit(ctx, account, "plugin:"+name+"/docx", CatalogPurpose); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Admit(WithPendingPluginSelection(ctx, nil), account, "plugin:"+name+"/docx", AgentPurpose); err == nil {
		t.Fatal("empty draft selected proofreader")
	}
	if _, err := s.ResolveFileOpener(ctx, id, name, "proofread"); !errors.Is(err, ErrPluginNotEnabled) {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE sessions SET plugin_selection='["official-doc-proofread"]'`); err != nil {
		t.Fatal(err)
	}
	for _, alreadyInstalled := range []bool{false, true} {
		if alreadyInstalled {
			if _, err := db.Exec("INSERT INTO plugin_installation VALUES('org','alice',$1,'old','missing')", name); err != nil {
				t.Fatal(err)
			}
		}
		opener, err := s.ResolveFileOpener(ctx, id, name, "proofread")
		if err != nil || opener.Default || opener.Server != "docx" {
			t.Fatal(opener, err)
		}
		admitted, err := s.Admit(ctx, id, "plugin:"+name+"/docx", WebPurpose)
		if err != nil || admitted.Transport != "stdio" || admitted.PackageRoot != packages[name].Root {
			t.Fatal(admitted, err)
		}
	}
}
