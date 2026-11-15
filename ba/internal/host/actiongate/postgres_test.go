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
		for _, table := range []string{"input_origin_bindings", "action_origins", "action_owner_locks"} {
			_, _ = d.Exec("DELETE FROM "+table+" WHERE owner_id=$1", owner)
		}
	}()

	errs := make(chan error, 5)
	var wg sync.WaitGroup
	for i := 0; i < 5; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			if e := s.Bind(ctx, owner, fmt.Sprintf("worker-%d", i), "req", []string{"root"}, Origin{ID: "root", Kind: "external", Material: "test", Places: []Place{{Connector: "feishu", Connection: "conn", Conversation: "current-chat"}}}); e != nil {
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
		source, e := s.Resolve(ctx, owner, fmt.Sprintf("worker-%d", i), "req")
		if e != nil || !source.External || len(source.IDs) != 1 || len(source.Places) != 1 || source.Places[0].Conversation != "current-chat" {
			t.Fatalf("worker %d: %+v %v", i, source, e)
		}
	}
}
