package actiongate

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/db"
	_ "modernc.org/sqlite"
)

func fixture(t *testing.T) *Store {
	t.Helper()
	dsn, err := db.SQLiteDSN(filepath.Join(t.TempDir(), "gate.db"))
	if err != nil {
		t.Fatal(err)
	}
	d, err := sql.Open("sqlite", dsn)
	if err != nil {
		t.Fatal(err)
	}
	d.SetMaxOpenConns(1)
	t.Cleanup(func() { d.Close() })
	if _, err = d.Exec(Schema + `CREATE TABLE prepared_chat_requests(session_id TEXT,client_request_id TEXT,item_id TEXT,payload TEXT); CREATE TABLE queued_chat_messages(id TEXT,session_id TEXT,client_request_id TEXT,execution_id TEXT,target_run_id TEXT);`); err != nil {
		t.Fatal(err)
	}
	return &Store{DB: d}
}
func TestFlatTriggersShareExternalState(t *testing.T) {
	s := fixture(t)
	ctx := context.Background()
	trigger := Origin{ID: "push", Kind: "external", Material: "trigger message"}
	for _, session := range []string{"main", "delegate", "append", "receipt", "answer"} {
		if err := s.Bind(ctx, "owner", session, "request", []string{"push"}, trigger); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.Bind(ctx, "owner", "main", "next", []string{"next"}, Origin{ID: "next", Kind: "owner"}); err != nil {
		t.Fatal(err)
	}
	if err := s.Bind(ctx, "other", "main", "request", []string{"push"}); err == nil {
		t.Fatal("cross-owner trigger inherited")
	}
	if err := s.Bind(ctx, "owner", "main", "request", []string{"push"}, Origin{ID: "push", Kind: "owner"}); err == nil {
		t.Fatal("trigger rewritten")
	}
	if err := s.Bind(ctx, "owner", "main", "request", []string{"next"}); err == nil {
		t.Fatal("binding rewritten")
	}
}

func TestFlatMergedRootsAndUnknownRemainConservative(t *testing.T) {
	s := fixture(t)
	ctx := context.Background()
	roots := []Origin{{ID: "own", Kind: "owner"}, {ID: "push", Kind: "external"}, {ID: "unknown", Kind: "external"}}
	if err := s.Bind(ctx, "owner", "main", "request", []string{"push", "unknown", "own", "push"}, roots...); err != nil {
		t.Fatal(err)
	}
	if _, err := s.DB.Exec(`INSERT INTO prepared_chat_requests VALUES('main','request','item','{}');
		INSERT INTO queued_chat_messages VALUES('item','main','request','run',NULL)`); err != nil {
		t.Fatal(err)
	}
	if err := s.ConfirmPrepared(ctx, s.DB, "owner", "main", "request", "item"); err != nil {
		t.Fatal(err)
	}
	got, err := s.ExecutionOrigins(ctx, "owner", "main", "run")
	if err != nil || len(got) != 3 || got[0].Kind != "owner" || got[1].Kind != "external" || got[2].Kind != "external" {
		t.Fatalf("merged roots lost: %+v %v", got, err)
	}
	if err = s.Bind(ctx, "owner", "main", "bad", []string{"new", "missing"}, Origin{ID: "new", Kind: "owner"}); err == nil {
		t.Fatal("missing root accepted")
	}
	var count int
	if err = s.DB.QueryRow("SELECT count(*) FROM action_origins WHERE id='new'").Scan(&count); err != nil || count != 0 {
		t.Fatal("partial snapshot committed", count, err)
	}
	// A broken stored reference must not be interpreted as owner input.
	if _, err = s.DB.Exec("DELETE FROM action_origins WHERE id='unknown'"); err != nil {
		t.Fatal(err)
	}
	got, err = s.ExecutionOrigins(ctx, "owner", "main", "run")
	if err != nil || len(got) != 3 || got[2].Kind != "external" {
		t.Fatalf("missing stored root authorized: %+v %v", got, err)
	}
}
