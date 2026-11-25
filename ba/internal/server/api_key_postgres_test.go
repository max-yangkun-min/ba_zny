//go:build acceptance

package server

import (
	"context"
	"sync"
	"testing"
	"time"
)

func TestTouchLastUsedPostgres(t *testing.T) {
	store := postgresStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	wholeSecond := time.Date(2026, 11, 25, 0, 0, 0, 0, time.UTC)
	withinWindow := wholeSecond.Add(time.Minute)
	if _, err := store.DB.ExecContext(ctx, `INSERT INTO user_api_keys(id,last_used_at)
		VALUES ('a','2026-11-25T00:00:00+00:00'), ('z',NULL)`); err != nil {
		t.Fatal(err)
	}

	start := make(chan struct{})
	var writers sync.WaitGroup
	errs := make([]error, 2)
	for i, when := range []time.Time{withinWindow, wholeSecond} {
		writers.Go(func() {
			<-start
			errs[i] = store.TouchLastUsed(ctx, map[string]time.Time{"z": when, "a": when})
		})
	}
	close(start)
	writers.Wait()
	for _, err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	var got string
	if err := store.DB.QueryRowContext(ctx, `SELECT last_used_at FROM user_api_keys WHERE id='a'`).Scan(&got); err != nil {
		t.Fatal(err)
	}
	if got != "2026-11-25T00:00:00+00:00" {
		t.Fatalf("unexpected rewrite of recent legacy stamp: %q", got)
	}
	if err := store.DB.QueryRowContext(ctx, `SELECT last_used_at FROM user_api_keys WHERE id='z'`).Scan(&got); err != nil {
		t.Fatal(err)
	}
	parsed, err := time.Parse(time.RFC3339Nano, got)
	if err != nil || (!parsed.Equal(wholeSecond) && !parsed.Equal(withinWindow)) {
		t.Fatalf("first-use timestamp = %q (parse error: %v)", got, err)
	}
}
