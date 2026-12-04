package consumer

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
)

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
	for _, q := range []string{`CREATE TABLE sessions(id TEXT PRIMARY KEY,user_id TEXT,status TEXT NOT NULL,updated_at TEXT NOT NULL)`, `INSERT INTO sessions VALUES('s1','alice','completed','')`, `CREATE TABLE session_search_documents(session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,body TEXT NOT NULL,history_signature TEXT NOT NULL,indexed_at TEXT NOT NULL)`} {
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
		if err != nil && !errors.Is(err, ErrFinalizationDeferred) {
			t.Fatal(err)
		}
	}
	var calls int
	if err := c.DB.QueryRow(`SELECT calls FROM effects`).Scan(&calls); err != nil || calls != 1 {
		t.Fatalf("calls=%d err=%v", calls, err)
	}
}

func TestPostgresUnchangedConsumeDoesNotWaitForProgressLock(t *testing.T) {
	c := pgFixture(t)
	ctx := context.Background()
	endedRun(t, c, "r1")
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	before, _ := c.ReadProgress(ctx, "s1")
	tx, err := c.DB.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	var seq int64
	if err = tx.QueryRow(`SELECT log_seq FROM session_event_progress WHERE session_id='s1' FOR UPDATE`).Scan(&seq); err != nil {
		t.Fatal(err)
	}
	probe, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	if err = c.Consume(probe, "s1"); err != nil {
		t.Fatalf("unchanged history waited for a writer: %v", err)
	}
	w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	appendRecord(t, w, "message", nil)
	if err = w.Close(); err != nil {
		t.Fatal(err)
	}
	blocked, stop := context.WithTimeout(ctx, 100*time.Millisecond)
	defer stop()
	if err = c.Consume(blocked, "s1"); err == nil {
		t.Fatal("changed history bypassed the progress lock")
	}
	if got, err := c.ReadProgress(ctx, "s1"); err != nil || got != before {
		t.Fatalf("failed transaction moved progress: %d %v", got, err)
	}
	if err = tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	if err = c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	if got, err := c.ReadProgress(ctx, "s1"); err != nil || got != before+1 {
		t.Fatalf("new event not consumed after lock release: %d %v", got, err)
	}
}

func TestPostgresMemoryPhaseSurvivesConcurrentWorkers(t *testing.T) {
	c := pgFixture(t)
	ctx := context.Background()
	endedRun(t, c, "r1")
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	f := Finalizer{Consumer: c, Generate: func(_ context.Context, job Finalization) (FinalizationResult, error) {
		if job.Task == "memory" {
			return FinalizationResult{}, ErrFinalizationDeferred
		}
		return FinalizationResult{NextTask: "memory"}, nil
	}, ApplyTx: func(context.Context, *sql.Tx, Finalization, FinalizationResult) error { return nil }}
	var wg sync.WaitGroup
	failures := make(chan error, 8)
	for range 8 {
		wg.Add(1)
		go func() { defer wg.Done(); failures <- f.Process(ctx, "s1", "r1") }()
	}
	wg.Wait()
	close(failures)
	for err := range failures {
		if err != nil && !errors.Is(err, ErrFinalizationDeferred) {
			t.Fatal(err)
		}
	}
	var payload, result string
	if err := c.DB.QueryRow(`SELECT payload,result FROM session_pending_finalization`).Scan(&payload, &result); err != nil {
		t.Fatal(err)
	}
	var job Finalization
	if err := json.Unmarshal([]byte(payload), &job); err != nil {
		t.Fatal(err)
	}
	if job.Task != "memory" || result != "" {
		t.Fatalf("phase=%q result=%q", job.Task, result)
	}
}

func TestPostgresSlowGenerationDoesNotBlockEventConsumption(t *testing.T) {
	c := pgFixture(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	endedRun(t, c, "r1")
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	entered, release := make(chan struct{}), make(chan struct{})
	f := Finalizer{Consumer: c, Generate: func(ctx context.Context, _ Finalization) (FinalizationResult, error) {
		close(entered)
		select {
		case <-release:
			return FinalizationResult{}, nil
		case <-ctx.Done():
			return FinalizationResult{}, ctx.Err()
		}
	}, ApplyTx: func(context.Context, *sql.Tx, Finalization, FinalizationResult) error { return nil }}
	done := make(chan error, 1)
	go func() { done <- f.Process(ctx, "s1", "r1") }()
	select {
	case <-entered:
	case <-ctx.Done():
		t.Fatal("generator did not enter")
	}
	endedRun(t, c, "r2")
	consumed := make(chan error, 1)
	go func() { consumed <- c.Consume(ctx, "s1") }()
	select {
	case err := <-consumed:
		if err != nil {
			t.Error(err)
		}
	case <-ctx.Done():
		t.Error("slow model blocked progress")
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}
