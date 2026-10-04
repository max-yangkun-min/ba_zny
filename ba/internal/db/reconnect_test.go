package db

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"net/url"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestSQLitePragmasSurviveConnectionReplacement(t *testing.T) {
	for _, name := range []string{"plain", "reserved ?#% space"} {
		t.Run(name, func(t *testing.T) {
			workspace := filepath.Join(t.TempDir(), name)
			if err := os.MkdirAll(workspace, 0700); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(workspace, ".sessions.db")
			uri := (&url.URL{Scheme: "file", Path: path}).String()
			raw, err := sql.Open("sqlite", uri)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := raw.Exec("CREATE TABLE sessions(id text); CREATE TABLE parent(id integer primary key); CREATE TABLE child(parent_id integer references parent(id))"); err != nil {
				t.Fatal(err)
			}
			if _, err := raw.Exec("CREATE TABLE alembic_version(version_num text); INSERT INTO alembic_version VALUES ('" + RequiredRevision + "')"); err != nil {
				t.Fatal(err)
			}
			if err := raw.Close(); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			database, err := Open(ctx, Options{Workspace: workspace})
			if err != nil {
				t.Fatal(err)
			}
			defer database.Close()
			for generation := 0; generation < 3; generation++ {
				conn, err := database.Conn(ctx)
				if err != nil {
					t.Fatal(err)
				}
				for pragma, want := range map[string]int{"synchronous": 1, "foreign_keys": 1, "busy_timeout": 5000} {
					var got int
					if err := conn.QueryRowContext(ctx, "PRAGMA "+pragma).Scan(&got); err != nil {
						t.Fatal(err)
					}
					if got != want {
						t.Errorf("generation %d %s = %d, want %d", generation, pragma, got, want)
					}
				}
				var mode string
				if err := conn.QueryRowContext(ctx, "PRAGMA journal_mode").Scan(&mode); err != nil {
					t.Fatal(err)
				}
				if mode != "wal" {
					t.Errorf("journal_mode = %q", mode)
				}
				if _, err := conn.ExecContext(ctx, "INSERT INTO child(parent_id) VALUES(999)"); err == nil {
					t.Error("orphan insert accepted")
				}
				// Force database/sql to discard the physical connection, as on a driver failure.
				_ = conn.Raw(func(any) error { return driver.ErrBadConn })
				_ = conn.Close()
			}
		})
	}
}
