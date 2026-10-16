package pluginconfig

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	_ "modernc.org/sqlite"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func fixture(t *testing.T) (*Store, *Contract, Identity) {
	t.Helper()
	dir := t.TempDir()
	db, err := sql.Open("sqlite", filepath.Join(dir, "db"))
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { db.Close() })
	_, err = db.Exec(`CREATE TABLE plugin_configuration(org_id TEXT,owner_id TEXT,plugin_id TEXT,scope TEXT,ciphertext TEXT,revision BIGINT,status TEXT,PRIMARY KEY(org_id,owner_id,plugin_id,scope))`)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE connector_connection(owner_id TEXT,connector_id TEXT,org_id TEXT,package_digest TEXT,config_revision BIGINT,revision BIGINT,status TEXT,state_ciphertext TEXT,account_label TEXT,verified_at TEXT,PRIMARY KEY(owner_id,connector_id))`); err != nil {
		t.Fatal(err)
	}

	store, err := New(context.Background(), db, filepath.Join(dir, "secrets"), filepath.Join(dir, "control"))
	if err != nil {
		t.Fatal(err)
	}
	c := &Contract{Schema: map[string]any{"type": "object", "properties": map[string]any{"key": map[string]any{"type": "string"}, "password": map[string]any{"type": "string"}, "name": map[string]any{"type": "string"}}, "required": []any{"key", "password"}}, Fields: map[string]Field{"key": {"global", true, "API_KEY"}, "password": {"personal", true, ""}, "name": {"personal", false, ""}}}
	return store, c, Identity{"org", "alice", true}
}
func update(t *testing.T, s *Store, c *Contract, id Identity, scope string, ops ...SetOperation) *State {
	t.Helper()
	out, err := s.Update(context.Background(), id, "demo", scope, c, Update{Set: ops})
	if err != nil {
		t.Fatal(err)
	}
	return out
}
func TestCredentialIsolationRevisionAndRecovery(t *testing.T) {
	ctx := context.Background()
	s, c, id := fixture(t)
	update(t, s, c, id, "global", SetOperation{"/key", "organization-secret"})
	first := update(t, s, c, id, "personal", SetOperation{"/password", "alice-secret"}, SetOperation{"/name", "Alice"})
	raw, _ := json.Marshal(first)
	if strings.Contains(string(raw), "alice-secret") {
		t.Fatal("secret echoed")
	}
	bob := Identity{"org", "bob", false}
	if _, err := s.Read(ctx, bob, "demo", "global", c); !errors.Is(err, ErrForbidden) {
		t.Fatal(err)
	}
	if _, err := s.Update(ctx, bob, "demo", "global", c, Update{}); !errors.Is(err, ErrForbidden) {
		t.Fatal(err)
	}
	update(t, s, c, bob, "personal", SetOperation{"/password", "bob-secret"})
	invocation, err := s.LoadInvocationConfig(ctx, bob, "demo", c)
	if err != nil || invocation.Credentials["password"] != "bob-secret" || invocation.GlobalEnv["API_KEY"] != "organization-secret" {
		t.Fatal(invocation, err)
	}
	meta := map[string]any{Namespace + "/auth": map[string]any{"status": "login_required"}}
	if err = s.MarkAuthFailure(ctx, id, "demo", 1, true, meta); err != nil {
		t.Fatal(err)
	}
	alice, _ := s.Read(ctx, id, "demo", "personal", c)
	bobState, _ := s.Read(ctx, bob, "demo", "personal", c)
	if alice.AuthStatus != "expired" || bobState.AuthStatus != "ready" {
		t.Fatal(alice, bobState)
	}
	second := update(t, s, c, id, "personal", SetOperation{"/password", "new-secret"})
	_ = s.MarkAuthFailure(ctx, id, "demo", 1, true, meta)
	alice, _ = s.Read(ctx, id, "demo", "personal", c)
	if alice.AuthStatus != "ready" || alice.Values["name"] != "Alice" {
		t.Fatal(alice)
	}
	_, err = s.Update(ctx, id, "demo", "personal", c, Update{ExpectedRevision: first.Revision, Set: []SetOperation{{"/name", "stale"}}})
	if !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	_, err = s.Update(ctx, id, "demo", "personal", c, Update{ExpectedRevision: second.Revision, Remove: []string{"/password"}})
	if err == nil {
		t.Fatal("required secret cleared")
	}
	rows, err := s.DB.Query(`SELECT ciphertext FROM plugin_configuration`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var encrypted string
		rows.Scan(&encrypted)
		if strings.Contains(encrypted, "secret") {
			t.Fatal("plaintext persisted")
		}
	}
	otherOrg := Identity{"another-org", "alice", true}
	empty, err := s.Read(ctx, otherOrg, "demo", "personal", c)
	if err != nil || empty.Revision != nil {
		t.Fatal(empty, err)
	}
}
func TestKeysPersistAndMissingKeyRequiresRestore(t *testing.T) {
	dir := t.TempDir()
	secrets := filepath.Join(dir, "secrets")
	control := filepath.Join(dir, "control")
	keys, err := LoadKeys(secrets, control, false)
	if err != nil {
		t.Fatal(err)
	}
	ciphertext, err := keys.encrypt([]byte("secret"), []byte("alice"))
	if err != nil {
		t.Fatal(err)
	}
	restarted, err := LoadKeys(secrets, control, true)
	if err != nil {
		t.Fatal(err)
	}
	clear, err := restarted.decrypt(ciphertext, []byte("alice"))
	if err != nil || string(clear) != "secret" {
		t.Fatal(err)
	}
	if _, err = restarted.decrypt(ciphertext, []byte("bob")); !errors.Is(err, ErrRestore) {
		t.Fatal(err)
	}
	info, _ := os.Stat(filepath.Join(secrets, "master.key"))
	if info.Mode().Perm() != 0600 {
		t.Fatal(info.Mode())
	}
	os.Remove(filepath.Join(secrets, "master.key"))
	if _, err = LoadKeys(secrets, control, true); !errors.Is(err, ErrRestore) {
		t.Fatal(err)
	}
	if _, err = os.Stat(filepath.Join(secrets, "master.key")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("replacement key published")
	}
}
func TestPackageReferencesAreOfflineAndSecretsMasked(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "plugin.json"), []byte(`{"extensions":{"cn.com.bladeai.agent":{"config":{"schema":"./schema.json","fields":{"key":{"scope":"global","secret":true,"env":"API_KEY"},"account":{"scope":"personal","secret":false}}}}}}`), 0600)
	os.WriteFile(filepath.Join(dir, "schema.json"), []byte(`{"type":"object","properties":{"key":{"type":"string"},"account":{"$ref":"account.json"}},"required":["key","account"]}`), 0600)
	os.WriteFile(filepath.Join(dir, "account.json"), []byte(`{"type":"object","properties":{"password":{"type":"string"}},"allOf":[{"properties":{"password":{"writeOnly":true}}}],"required":["password"]}`), 0600)
	c, err := LoadContract(dir)
	if err != nil {
		t.Fatal(err)
	}
	if c.validate("personal", map[string]any{"account": map[string]any{"password": "secret"}}) != nil {
		t.Fatal("local reference failed")
	}
	filled := []string{}
	out := mask(map[string]any{"password": "secret"}, c.Schema["properties"].(map[string]any)["account"], "/account", &filled)
	raw, _ := json.Marshal(out)
	if strings.Contains(string(raw), "secret") || len(filled) != 1 {
		t.Fatal(out, filled)
	}
	os.WriteFile(filepath.Join(dir, "schema.json"), []byte(`{"type":"object","properties":{"key":{"type":"string"},"account":{"$ref":"https://example.com/schema.json"}}}`), 0600)
	if _, err = LoadContract(dir); !errors.Is(err, ErrContract) {
		t.Fatal(err)
	}
}

func TestPersonalOnlyConfigWithoutOrganization(t *testing.T) {
	s, c, id := fixture(t)
	id.OrgID = ""
	delete(c.Fields, "key")
	delete(c.Schema["properties"].(map[string]any), "key")
	c.Schema["required"] = []any{"password"}
	update(t, s, c, id, "personal", SetOperation{"/password", "personal-only-secret"})
	v, err := s.LoadInvocationConfig(context.Background(), id, "demo", c)
	if err != nil || v.Credentials["password"] != "personal-only-secret" || len(v.GlobalEnv) != 0 || v.AuthStatus != "ready" {
		t.Fatal(v, err)
	}
}

func TestSharedProcessStartsBeforePersonalLogin(t *testing.T) {
	s, c, id := fixture(t)
	update(t, s, c, id, "global", SetOperation{"/key", "first"})
	env, revision, err := s.LoadGlobalConfig(context.Background(), id, "demo", c)
	if err != nil || env["API_KEY"] != "first" || revision != 1 {
		t.Fatal(env, revision, err)
	}
	if _, err = s.LoadInvocationConfig(context.Background(), id, "demo", c); !errors.Is(err, ErrRequired) {
		t.Fatal("personal login unexpectedly ready", err)
	}
	update(t, s, c, id, "global", SetOperation{"/key", "second"})
	env, revision, err = s.LoadGlobalConfig(context.Background(), id, "demo", c)
	if err != nil || env["API_KEY"] != "second" || revision != 2 {
		t.Fatal(env, revision, err)
	}
}

func TestOrdinaryConnectorExtensionDoesNotPermitEmptyConfig(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "plugin.json"), []byte(`{"extensions":{"cn.com.bladeai.agent":{"connector":true,"config":{"schema":"config.json","fields":{}}}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "config.json"), []byte(`{"type":"object","properties":{}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadContract(root); !errors.Is(err, ErrContract) {
		t.Fatal("ordinary extension bypassed config validation", err)
	}
	if _, err := LoadConnectorContract(root); err != nil {
		t.Fatal("explicit local connector config failed", err)
	}
}
