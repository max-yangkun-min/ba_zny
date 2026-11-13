package actiongate

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"strings"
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
			errs <- s.MarkPrivate(ctx, owner, fmt.Sprintf("worker-%d", i), "req")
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
		if e != nil || !source.External || !source.Private || len(source.IDs) != 1 || len(source.Places) != 1 || source.Places[0].Conversation != "current-chat" {
			t.Fatalf("worker %d: %+v %v", i, source, e)
		}
	}
}

func TestFrozenApprovalPostgreSQLConcurrentWorkers(t *testing.T) {
	url := os.Getenv("ACTIONGATE_TEST_PG_URL")
	if url == "" {
		t.Skip("requires temporary migrated PostgreSQL")
	}
	database, err := sql.Open("pgx", url)
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	owner := fmt.Sprintf("approval-test-%d", time.Now().UnixNano())
	s := &Store{DB: database, Postgres: true, CipherKey: []byte(strings.Repeat("k", 32))}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	defer func() {
		for _, table := range []string{"action_approval_events", "connector_approvals", "action_owner_locks"} {
			_, _ = database.Exec("DELETE FROM "+table+" WHERE owner_id=$1", owner)
		}
	}()
	call := Call{Owner: owner, Session: "session", Request: "request", Execution: "execution", ToolCall: "call", Adapter: "connector", Source: "mail", Tool: "message_send", Arguments: map[string]any{"body": "frozen"}}
	results := make(chan error, 5)
	for i := 0; i < 5; i++ {
		go func() {
			a, e := s.Check(ctx, call, "ask", true, false, nil, nil)
			if e == nil && (a == nil || a.Call.Arguments["body"] != "frozen") {
				e = fmt.Errorf("lost frozen content")
			}
			results <- e
		}()
	}
	for i := 0; i < 5; i++ {
		if e := <-results; e != nil {
			t.Fatal(e)
		}
	}
	var n int
	if e := database.QueryRow("SELECT count(*) FROM connector_approvals WHERE owner_id=$1", owner).Scan(&n); e != nil || n != 1 {
		t.Fatal(n, e)
	}
	if e := database.QueryRow("SELECT count(*) FROM action_approval_events WHERE owner_id=$1", owner).Scan(&n); e != nil || n != 1 {
		t.Fatal(n, e)
	}

	a, e := s.List(ctx, owner, "")
	if e != nil || len(a) != 1 {
		t.Fatal(a, e)
	}
	_, e = s.Decide(ctx, owner, owner, a[0].ID, Decision{Revision: a[0].Revision, Digest: a[0].Digest, Request: "owner-input", Approve: true}, time.Now())
	if e != nil {
		t.Fatal(e)
	}
	claims := make(chan *Approval, 5)
	for range 5 {
		go func() {
			v, e := s.Claim(ctx, owner, a[0].ID, "connector", time.Now())
			if e != nil {
				results <- e
			}
			claims <- v
		}()
	}
	count := 0
	for range 5 {
		if <-claims != nil {
			count++
		}
	}
	if count != 1 {
		t.Fatal("multiple workers claimed", count)
	}
}
