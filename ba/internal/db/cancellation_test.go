package db

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestSQLiteCancellationKeepsSameConnectionUsable(t *testing.T) {
	workspace := t.TempDir()
	writer, err := sql.Open("sqlite", filepath.Join(workspace, ".sessions.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	if _, err := writer.Exec(`CREATE TABLE sessions(id INTEGER PRIMARY KEY);
		WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<100)
		INSERT INTO sessions SELECT n FROM ids`); err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Exec("CREATE TABLE alembic_version(version_num text); INSERT INTO alembic_version VALUES ('" + RequiredRevision + "')"); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	database, err := Open(ctx, Options{Workspace: workspace})
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	// Pin one physical connection so the driver's pool validation cannot hide a leak.
	conn, err := database.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	var original any
	if err := conn.Raw(func(raw any) error { original = raw; return nil }); err != nil {
		t.Fatal(err)
	}
	// Match the pool's ownership: keep the connection exclusive until rows close.
	var connectionMu sync.Mutex
	check := func() error {
		connectionMu.Lock()
		defer connectionMu.Unlock()
		var count int
		if err := conn.QueryRowContext(ctx, "SELECT COUNT(*) FROM sessions").Scan(&count); err != nil {
			return err
		}
		if count != 100 {
			return fmt.Errorf("count = %d, want 100", count)
		}
		return nil
	}
	if err := check(); err != nil {
		t.Fatal(err)
	}
	for _, stage := range []string{"before_query", "during_query", "after_rows"} {
		if !t.Run(stage, func(t *testing.T) {
			const workers, attempts = 4, 256
			var wg sync.WaitGroup
			failures := make(chan error, workers+1)
			for worker := 0; worker < workers; worker++ {
				wg.Add(1)
				go func() {
					defer wg.Done()
					for i := 0; i < attempts; i++ {
						connectionMu.Lock()
						queryCtx, cancelQuery := context.WithCancel(ctx)
						var timer *time.Timer
						switch stage {
						case "before_query":
							cancelQuery()
						case "during_query":
							// Vary cancellation across prepare, step and result ownership transfer.
							timer = time.AfterFunc(time.Duration(1+i%20)*time.Microsecond, cancelQuery)
						}
						rows, queryErr := conn.QueryContext(queryCtx, "SELECT id FROM sessions ORDER BY id DESC")
						if rows != nil {
							if stage == "after_rows" {
								cancelQuery()
							}
							for rows.Next() {
								var id int
								if queryErr = rows.Scan(&id); queryErr != nil {
									break
								}
							}
							if queryErr == nil {
								queryErr = rows.Err()
							}
							if closeErr := rows.Close(); queryErr == nil {
								queryErr = closeErr
							}
						}
						if timer != nil {
							timer.Stop()
						}
						contextErr := queryCtx.Err()
						cancelQuery()
						connectionMu.Unlock()
						if queryErr != nil && !errors.Is(contextErr, context.Canceled) {
							failures <- fmt.Errorf("query %d: %w", i, queryErr)
							return
						}
						if stage == "before_query" && !errors.Is(queryErr, context.Canceled) {
							failures <- fmt.Errorf("already canceled query returned %v", queryErr)
							return
						}
					}
				}()
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
				for i := 0; i < attempts; i++ {
					if err := check(); err != nil {
						failures <- fmt.Errorf("uncanceled query %d: %w", i, err)
						return
					}
				}
			}()
			wg.Wait()
			close(failures)
			for err := range failures {
				t.Error(err)
			}
			if err := check(); err != nil {
				t.Errorf("after cancellation stopped: %v", err)
			}
		}) {
			return
		}
	}
	if err := conn.PingContext(ctx); err != nil {
		t.Fatal(err)
	}
	if err := conn.Raw(func(raw any) error {
		if raw != original {
			return errors.New("physical connection was replaced")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	// A leaked read statement also prevents a different connection from checkpointing WAL.
	if _, err := writer.ExecContext(ctx, "UPDATE sessions SET id=id WHERE id=1"); err != nil {
		t.Fatal(err)
	}
	var busy, logFrames, checkpointed int
	if err := writer.QueryRowContext(ctx, "PRAGMA wal_checkpoint(TRUNCATE)").Scan(&busy, &logFrames, &checkpointed); err != nil {
		t.Fatal(err)
	}
	if busy != 0 || logFrames != 0 || checkpointed != 0 {
		t.Fatalf("WAL checkpoint blocked: busy=%d log=%d checkpointed=%d", busy, logFrames, checkpointed)
	}
}
