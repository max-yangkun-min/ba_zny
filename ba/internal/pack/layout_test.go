package pack

import (
	"context"
	"database/sql"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestConcurrentLayoutWritesAcrossStores(t *testing.T) {
	for _, driver := range []string{"sqlite", "pgx"} {
		t.Run(driver, func(t *testing.T) {
			dsn := "file:" + filepath.Join(t.TempDir(), "packs.db") + "?_pragma=busy_timeout(5000)"
			if driver == "pgx" {
				raw := os.Getenv("PACK_TEST_POSTGRES")
				if raw == "" {
					t.Skip("set PACK_TEST_POSTGRES")
				}
				schema := fmt.Sprintf("pack_concurrent_%d", os.Getpid())
				admin, e := sql.Open(driver, raw)
				if e != nil {
					t.Fatal(e)
				}
				defer admin.Close()
				if _, e = admin.Exec("CREATE SCHEMA " + schema); e != nil {
					t.Fatal(e)
				}
				defer admin.Exec("DROP SCHEMA " + schema + " CASCADE")
				u, e := url.Parse(raw)
				if e != nil {
					t.Fatal(e)
				}
				q := u.Query()
				q.Set("search_path", schema)
				u.RawQuery = q.Encode()
				dsn = u.String()
			}
			first, e := sql.Open(driver, dsn)
			if e != nil {
				t.Fatal(e)
			}
			defer first.Close()
			second, e := sql.Open(driver, dsn)
			if e != nil {
				t.Fatal(e)
			}
			defer second.Close()
			for _, q := range []string{`CREATE TABLE user_preferences(user_id TEXT,"key" TEXT,value TEXT,PRIMARY KEY(user_id,"key"))`, `CREATE TABLE pack_version(name TEXT,version TEXT,manifest TEXT,files TEXT,digest TEXT,author_user_id TEXT,created_at TEXT,PRIMARY KEY(name,version))`, `CREATE TABLE pack_install(user_id TEXT,name TEXT,version TEXT,enabled BOOLEAN,source TEXT,updated_at TEXT,PRIMARY KEY(user_id,name))`} {
				if _, e = first.Exec(q); e != nil {
					t.Fatal(e)
				}
			}
			a, b := &Store{DB: first, Postgres: driver == "pgx", Original: original(t), cache: map[string]cached{}}, &Store{DB: second, Postgres: driver == "pgx", Original: original(t), cache: map[string]cached{}}
			start := make(chan struct{})
			results := make(chan error, 2)
			for _, item := range []struct {
				s  *Store
				id string
			}{{a, "right.browser"}, {b, "right.phone"}} {
				go func() {
					<-start
					_, e := item.s.ApplyLayout(context.Background(), "alice", []Operation{{Op: "hide", Target: item.id}})
					results <- e
				}()
			}
			close(start)
			for range 2 {
				if e = <-results; e != nil {
					t.Fatal(e)
				}
			}
			final, e := a.Profile(context.Background(), "alice")
			if e != nil || !slices.Equal(final.Hidden, []string{"right.browser", "right.phone"}) {
				t.Fatal("a concurrent patch was lost", e, final.Hidden)
			}
		})
	}
}
