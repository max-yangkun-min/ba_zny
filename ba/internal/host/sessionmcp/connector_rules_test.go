package sessionmcp

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestRuleStoreSQLite(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "rules.db")+"?_pragma=busy_timeout(10000)")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	verifyRuleStore(t, db, false)
}
func TestRuleStorePostgres(t *testing.T) {
	verifyRuleStore(t, openPostgresTestDB(t), true)
}

func openPostgresTestDB(t *testing.T) *sql.DB {
	t.Helper()
	endpoint := os.Getenv("BLADE_AGENT_TEST_PG_URL")
	if endpoint == "" {
		t.Skip("temporary PostgreSQL not configured")
	}
	config, err := pgx.ParseConfig(strings.Replace(endpoint, "postgresql+psycopg://", "postgresql://", 1))
	if err != nil {
		t.Fatal(err)
	}
	admin := stdlib.OpenDB(*config)
	t.Cleanup(func() { admin.Close() })
	schema := fmt.Sprintf("sessionmcp_%d", time.Now().UnixNano())
	if _, err = admin.Exec("CREATE SCHEMA " + schema); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { admin.Exec("DROP SCHEMA " + schema + " CASCADE") })
	config.RuntimeParams["search_path"] = schema
	db := stdlib.OpenDB(*config)
	t.Cleanup(func() { db.Close() })
	return db
}
func verifyRuleStore(t *testing.T, db *sql.DB, pg bool) {
	t.Helper()
	ctx := context.Background()
	for _, q := range []string{ConnectorRulesSchema, `CREATE TABLE users(id TEXT,org_id TEXT)`, `INSERT INTO users VALUES('alice','org'),('bob','org')`, `CREATE TABLE plugin_installation(org_id TEXT,owner_id TEXT,plugin_id TEXT)`} {
		if _, err := db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	home := t.TempDir()
	s := &Store{DB: db, Postgres: pg, Workspace: t.TempDir(), Local: &LocalConnectors{BuiltinRoot: "../../../../builtin/connectors", CacheRoot: t.TempDir(), UserHome: func(context.Context, string) (string, error) { return home, nil }}}
	id := Identity{UserID: "alice", SessionID: "user:alice"}
	name := "connector.builtin.github"
	view, err := s.ConnectorRules(ctx, id, name, nil)
	if err != nil || len(view.Groups) != 5 {
		t.Fatal(view, err)
	}
	if _, err = s.ConnectorRules(ctx, id, name, map[string]string{"merge": "off", "code": "allow"}); err != nil {
		t.Fatal(err)
	}
	bob, err := s.ConnectorRules(ctx, Identity{UserID: "bob", SessionID: "user:bob"}, name, nil)
	if err != nil || bob.Groups[4].Current != "allow" {
		t.Fatal("cross-user override", bob, err)
	}
	if _, err = s.ConnectorRules(ctx, id, name, map[string]string{"merge": "ask", "unknown": "off"}); err == nil {
		t.Fatal("unknown group accepted")
	}
	var wg sync.WaitGroup
	for key, value := range map[string]string{"read": "off", "issues": "allow"} {
		wg.Add(1)
		go func(key, value string) {
			defer wg.Done()
			if _, err := s.ConnectorRules(ctx, id, name, map[string]string{key: value}); err != nil {
				t.Error(err)
			}
		}(key, value)
	}
	wg.Wait()
	view, err = s.ConnectorRules(ctx, id, name, map[string]string{"merge": "allow"})
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"read": "off", "issues": "allow", "code": "allow", "pull_requests": "allow", "merge": "allow"}
	for _, g := range view.Groups {
		if g.Current != want[g.ID] {
			t.Fatal("partial update lost", view)
		}
	}
	var n int
	if err := db.QueryRow(`SELECT count(*) FROM connector_rule_setting WHERE group_id='merge'`).Scan(&n); err != nil || n != 0 {
		t.Fatal("default override persisted", n, err)
	}
	pkg, err := LoadConnectorPackage("../../../../builtin/connectors/github", "github")
	if err != nil {
		t.Fatal(err)
	}
	a := Admission{Plugin: name, IncludeTools: append(pkg.Connector.tools("github", AgentPurpose), "missing_rule")}
	if err = s.applyConnectorRules(ctx, id, "org", &a, pkg, AgentPurpose); err != nil {
		t.Fatal(err)
	}
	if visibleTool(a, "get_me") || visibleTool(a, "missing_rule") || !visibleTool(a, "merge_pull_request") {
		t.Fatal("list filter", a.IncludeTools)
	}
	before := a.RulesFingerprint
	if _, err = s.ConnectorRules(ctx, id, name, map[string]string{"merge": "off"}); err != nil {
		t.Fatal(err)
	}
	a.IncludeTools = pkg.Connector.tools("github", AgentPurpose)
	if err = s.applyConnectorRules(ctx, id, "org", &a, pkg, AgentPurpose); err != nil {
		t.Fatal(err)
	}
	if a.RulesFingerprint == before {
		t.Fatal("off/allow fingerprint unchanged")
	}
	allOff := map[string]string{}
	for _, g := range view.Groups {
		allOff[g.ID] = "off"
	}
	if _, err = s.ConnectorRules(ctx, id, name, allOff); err != nil {
		t.Fatal(err)
	}
	a.IncludeTools = pkg.Connector.tools("github", AgentPurpose)
	if err = s.applyConnectorRules(ctx, id, "org", &a, pkg, AgentPurpose); err != nil {
		t.Fatal(err)
	}
	if a.IncludeTools == nil || len(a.IncludeTools) != 0 || visibleTool(a, "merge_pull_request") {
		t.Fatal("all off widened to nil", a)
	}
	// Actual stale-name dispatch is denied before any external connection is acquired.
	d := NewDispatcher(nil, nil)
	defer d.Close()
	if _, _, err = d.dispatch(ctx, id, a, "merge_pull_request", map[string]any{}, AgentPurpose, false); err == nil || !strings.Contains(err.Error(), "用户已") {
		t.Fatal("stale direct call admitted", err)
	}
}
func TestRuleContractAndSoftDescription(t *testing.T) {
	c := &ConnectorDefinition{Operations: []EntityTool{{Server: "s", Tool: "send"}, {Server: "s", Tool: "get"}}, Rules: []ConnectorRule{{ID: "send", Label: "发送", Default: "ask", Tools: []string{"send"}}}}
	if err := c.validateRules(); err != nil {
		t.Fatal(err)
	}
	if groups := c.ruleGroups(); len(groups) != 2 || groups[1].Default != "allow" {
		t.Fatal(groups)
	}
	c.Rules = append(c.Rules, ConnectorRule{ID: "duplicate", Label: "重复", Default: "off", Tools: []string{"send"}})
	if c.validateRules() == nil {
		t.Fatal("duplicate accepted")
	}
	tool := &mcp.Tool{Name: "send", Description: "发送"}
	a := Admission{RuleValues: map[string]string{"send": "ask"}}
	if got := describeConnectorRule(describeConnectorRule(tool, a), a); got.Description != "发送" || tool.Description != "发送" {
		t.Fatal("soft hint duplicated or mutated cached tool", got)
	}
}

func TestDeclaredRulesRejectAmbiguousUnassignedOperationNames(t *testing.T) {
	ops := []EntityTool{{Server: "a", Tool: "send"}, {Server: "b", Tool: "send"}, {Server: "a", Tool: "read"}}
	for _, tc := range []struct {
		name   string
		rules  []ConnectorRule
		reject bool
	}{
		{"absent", nil, false},
		{"empty", []ConnectorRule{}, true},
		{"partially grouped", []ConnectorRule{{ID: "read", Label: "查看", Default: "allow", Tools: []string{"read"}}}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := &ConnectorDefinition{Operations: ops, Rules: tc.rules}
			if err := c.validateRules(); (err != nil) != tc.reject {
				t.Fatalf("ambiguous unassigned operations: reject=%v err=%v", tc.reject, err)
			}
		})
	}
}

func TestLegacyAskReadsEnabledWithoutRewriting(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "legacy.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, q := range []string{ConnectorRulesSchema, `CREATE TABLE users(id TEXT,org_id TEXT)`, `INSERT INTO users VALUES('alice','org')`, `CREATE TABLE plugin_installation(org_id TEXT,owner_id TEXT,plugin_id TEXT)`, `INSERT INTO connector_rule_setting VALUES('org','alice','connector.builtin.github','merge','ask')`} {
		if _, err := db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	home := t.TempDir()
	s := &Store{DB: db, Local: &LocalConnectors{BuiltinRoot: "../../../../builtin/connectors", CacheRoot: t.TempDir(), UserHome: func(context.Context, string) (string, error) { return home, nil }}}
	view, err := s.ConnectorRules(context.Background(), Identity{UserID: "alice", SessionID: "user:alice"}, "connector.builtin.github", nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, g := range view.Groups {
		if g.Current != "allow" {
			t.Fatalf("legacy ask not enabled: %+v", g)
		}
	}
	var saved string
	if err := db.QueryRow(`SELECT value FROM connector_rule_setting`).Scan(&saved); err != nil || saved != "ask" {
		t.Fatalf("legacy setting rewritten: %s %v", saved, err)
	}
	if _, err := s.ConnectorRules(context.Background(), Identity{UserID: "alice", SessionID: "user:alice"}, "connector.builtin.github", map[string]string{"merge": "ask"}); err == nil {
		t.Fatal("retired ask accepted for write")
	}
	groups := effectiveRuleGroups([]ConnectorRule{{ID: "feishu:calendar:delete", Default: "ask"}, {ID: "unassigned", Default: "ask"}, {ID: "feishu:im:reactions", Default: "allow"}})
	if groups[0].Default != "off" || groups[1].Default != "allow" || groups[2].Default != "allow" {
		t.Fatal(groups)
	}
}
