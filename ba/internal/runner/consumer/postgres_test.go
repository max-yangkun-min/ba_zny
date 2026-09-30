package consumer

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
)

// Each test owns a schema; never truncate or migrate the caller's database.
func pgFixture(t *testing.T) Consumer {
	t.Helper()
	url := os.Getenv("BLADE_AGENT_TEST_PG_URL")
	if url == "" {
		t.Skip("BLADE_AGENT_TEST_PG_URL is not set")
	}
	config, err := pgx.ParseConfig(url)
	if err != nil {
		t.Fatal(err)
	}
	admin := stdlib.OpenDB(*config)
	t.Cleanup(func() { admin.Close() })
	schema := fmt.Sprintf("p9r4_%d", time.Now().UnixNano())
	if _, err = admin.Exec(`CREATE SCHEMA ` + schema); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := admin.Exec(`DROP SCHEMA ` + schema + ` CASCADE`); err != nil {
			t.Error(err)
		}
	})
	config.RuntimeParams["search_path"] = schema
	db := stdlib.OpenDB(*config)
	t.Cleanup(func() { db.Close() })
	for _, q := range []string{`CREATE TABLE sessions(id TEXT PRIMARY KEY,status TEXT NOT NULL,updated_at TEXT NOT NULL)`, `INSERT INTO sessions VALUES('s1','completed','')`, `CREATE TABLE session_search_documents(session_id TEXT PRIMARY KEY,history_signature TEXT NOT NULL)`} {
		if _, err = db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	c := Consumer{DB: db, Workspace: t.TempDir(), Postgres: true}
	if err = os.MkdirAll(filepath.Join(c.Workspace, "s1", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.MkdirAll(filepath.Join(c.Workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	if err = c.EnsureSchema(context.Background()); err != nil {
		t.Fatal(err)
	}
	return c
}

func TestPostgresConcurrentConsumeAndFinalization(t *testing.T) {
	c := pgFixture(t)
	ctx := context.Background()
	endedRun(t, c, "r1")
	var wg sync.WaitGroup
	failures := make(chan error, 8)
	for range 8 {
		wg.Add(1)
		go func() { defer wg.Done(); failures <- c.Consume(ctx, "s1") }()
	}
	wg.Wait()
	close(failures)
	for err := range failures {
		if err != nil {
			t.Fatal(err)
		}
	}
	var jobs int
	if err := c.DB.QueryRow(`SELECT COUNT(*) FROM session_pending_finalization`).Scan(&jobs); err != nil || jobs != 1 {
		t.Fatalf("jobs=%d err=%v", jobs, err)
	}
	if _, err := c.DB.Exec(`CREATE TABLE effects(id TEXT PRIMARY KEY, calls INTEGER NOT NULL); INSERT INTO effects VALUES('r1',0)`); err != nil {
		t.Fatal(err)
	}
	f := Finalizer{Consumer: c, Generate: func(context.Context, Finalization) (FinalizationResult, error) { return FinalizationResult{}, nil }, ApplyTx: func(ctx context.Context, tx *sql.Tx, _ Finalization, _ FinalizationResult) error {
		_, err := tx.ExecContext(ctx, `UPDATE effects SET calls=calls+1 WHERE id='r1'`)
		return err
	}}
	failures = make(chan error, 8)
	for range 8 {
		wg.Add(1)
		go func() { defer wg.Done(); failures <- f.Process(ctx, "s1", "r1") }()
	}
	wg.Wait()
	close(failures)
	for err := range failures {
		if err != nil {
			t.Fatal(err)
		}
	}
	var calls int
	if err := c.DB.QueryRow(`SELECT calls FROM effects`).Scan(&calls); err != nil || calls != 1 {
		t.Fatalf("calls=%d err=%v", calls, err)
	}
}
