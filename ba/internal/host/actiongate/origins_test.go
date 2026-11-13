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
func TestFlatTriggersShareExternalAndPrivateState(t *testing.T) {
	s := fixture(t)
	ctx := context.Background()
	trigger := Origin{ID: "push", Kind: "external", Material: "trigger message", Places: []Place{{Connector: "feishu", Connection: "conn", Conversation: "chat"}}}
	for _, session := range []string{"main", "delegate", "append", "receipt", "answer"} {
		if err := s.Bind(ctx, "owner", session, "request", []string{"push"}, trigger); err != nil {
			t.Fatal(err)
		}
		got, err := s.Resolve(ctx, "owner", session, "request")
		if err != nil || !got.External || len(got.IDs) != 1 || len(got.Materials) != 1 {
			t.Fatalf("lost trigger: %+v %v", got, err)
		}
	}
	if err := s.MarkPrivate(ctx, "owner", "delegate", "request"); err != nil {
		t.Fatal(err)
	}
	// Re-registration must not reset the runtime private-read mark.
	if err := s.Bind(ctx, "owner", "main", "request", []string{"push"}, trigger); err != nil {
		t.Fatal(err)
	}
	for _, session := range []string{"main", "delegate", "append", "receipt", "answer"} {
		got, err := s.Resolve(ctx, "owner", session, "request")
		if err != nil || !got.Private {
			t.Fatalf("private read lost: %+v %v", got, err)
		}
	}
	if err := s.Bind(ctx, "owner", "main", "next", []string{"next"}, Origin{ID: "next", Kind: "owner"}); err != nil {
		t.Fatal(err)
	}
	got, err := s.Resolve(ctx, "owner", "main", "next")
	if err != nil || got.External || got.Private {
		t.Fatalf("unrelated chain tainted: %+v %v", got, err)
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
	roots := []Origin{{ID: "own", Kind: "owner"}, {ID: "push", Kind: "external", Places: []Place{{Connector: "feishu", Connection: "conn", Conversation: "chat"}}}, {ID: "unknown", Kind: "external"}}
	if err := s.Bind(ctx, "owner", "main", "request", []string{"push", "unknown", "own", "push"}, roots...); err != nil {
		t.Fatal(err)
	}
	got, err := s.Resolve(ctx, "owner", "main", "request")
	if err != nil || !got.Bound || !got.External || !got.Unresolved || len(got.IDs) != 3 || len(got.Places) != 1 {
		t.Fatalf("merged roots lost: %+v %v", got, err)
	}
	got, err = s.Resolve(ctx, "owner", "main", "unbound")
	if err != nil || got.Bound || !got.External {
		t.Fatalf("unbound source authorized: %+v %v", got, err)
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
	got, err = s.Resolve(ctx, "owner", "main", "request")
	if err != nil || !got.External || !got.Unresolved {
		t.Fatalf("missing stored root authorized: %+v %v", got, err)
	}
}
