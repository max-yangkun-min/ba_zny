package sessionmcp

import (
	"context"
	"database/sql"
	_ "modernc.org/sqlite"
	"testing"
)

func TestBuiltinKnowledgeIsAvailableWithoutInstallationAndKeepsOwnership(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, query := range []string{
		`CREATE TABLE users(id TEXT,org_id TEXT)`,
		`CREATE TABLE sessions(id TEXT,user_id TEXT,plugin_selection TEXT)`,
		`CREATE TABLE plugin_installation(org_id TEXT,owner_id TEXT,plugin_id TEXT,digest TEXT,package_root TEXT)`,
		`INSERT INTO users VALUES('alice','org'),('bob','org')`,
		`INSERT INTO sessions VALUES('owned','alice','[]'),('foreign','bob','[]')`,
	} {
		if _, err := db.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	s := &Store{DB: db, BuiltinPackages: BuiltinPackages{"knowledge-library": {Root: "../../../../builtin/plugins/knowledge-library", Digest: "v1"}}}
	ctx := context.Background()
	for _, session := range []string{"owned", "user:alice"} {
		id := Identity{UserID: "alice", SessionID: session}
		entries, err := s.List(ctx, id)
		if err != nil || len(entries) != 1 || !entries[0].Entities || entries[0].Status != "可用" {
			t.Fatalf("entries=%+v err=%v", entries, err)
		}
		admitted, err := s.Admit(ctx, id, "plugin:knowledge-library/library", AgentPurpose)
		if err != nil || admitted.Transport != "builtin" {
			t.Fatalf("admission=%+v err=%v", admitted, err)
		}
	}
	if _, err := s.Admit(ctx, Identity{UserID: "alice", SessionID: "foreign"}, "plugin:knowledge-library/library", AgentPurpose); err == nil {
		t.Fatal("foreign session admitted")
	}
}
