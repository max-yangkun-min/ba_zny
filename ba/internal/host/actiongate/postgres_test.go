package actiongate

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"sync"
	"testing"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"
)

func TestOriginsPostgreSQLConcurrentWorkers(t *testing.T) {
	url := os.Getenv("ACTIONGATE_TEST_PG_URL")
	if url == "" {
		t.Skip("requires a migrated temporary PostgreSQL database")
	}
	d, err := sql.Open("pgx", url)
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	s := &Store{DB: d, Postgres: true}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	owner := fmt.Sprintf("origin-test-%d", time.Now().UnixNano())
	defer func() {
		for _, table := range []string{"input_origin_bindings", "action_origins"} {
			_, _ = d.Exec("DELETE FROM "+table+" WHERE owner_id=$1", owner)
		}
	}()

	errs := make(chan error, 5)
	var wg sync.WaitGroup
	for i := 0; i < 5; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			if e := s.Bind(ctx, owner, fmt.Sprintf("worker-%d", i), "req", []string{"root"}, Origin{ID: "root", Kind: "external", Material: "test"}); e != nil {
				errs <- e
				return
			}
			errs <- nil
		}(i)
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		if e != nil {
			t.Fatal(e)
		}
	}
	for i := 0; i < 5; i++ {
		var roots string
		e := d.QueryRowContext(ctx, "SELECT origin_ids FROM input_origin_bindings WHERE owner_id=$1 AND session_id=$2 AND request_id='req'", owner, fmt.Sprintf("worker-%d", i)).Scan(&roots)
		if e != nil || roots != `["root"]` {
			t.Fatalf("worker %d: %s %v", i, roots, e)
		}
	}
}
