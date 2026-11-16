package modelcatalog

import (
	"context"
	"database/sql"
	"sync/atomic"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

func testStore(t *testing.T) *Store {
	t.Helper()
	database, err := sql.Open("sqlite", "file:"+t.TempDir()+"/cache.db")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	// Match the production SQLite pool; parallel connections can race a refresh
	// write against stale reads and produce SQLITE_BUSY instead of testing deduplication.
	database.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = database.Close() })
	store, err := NewStore(context.Background(), database, false)
	if err != nil {
		t.Fatalf("new store: %v", err)
	}
	return store
}

func TestPayloadServesFreshEntryWithoutUpstream(t *testing.T) {
	store := testStore(t)
	var calls int32
	service := NewService(store, func(context.Context, Scope) (string, error) {
		atomic.AddInt32(&calls, 1)
		return `{"models":[]}`, nil
	})
	for i := 0; i < 3; i++ {
		if _, err := service.Payload(context.Background(), "k", Scope{Key: "anonymous"}); err != nil {
			t.Fatalf("payload: %v", err)
		}
	}
	if calls != 1 {
		t.Fatalf("fresh entry must not re-query: calls=%d", calls)
	}
}

func TestPayloadServesStaleEntryAndSchedulesOneRefresh(t *testing.T) {
	store := testStore(t)
	var calls int32
	service := NewService(store, func(context.Context, Scope) (string, error) {
		atomic.AddInt32(&calls, 1)
		return `{"models":[]}`, nil
	})
	service.Start()
	t.Cleanup(service.Close)

	if _, err := service.Payload(context.Background(), "k", Scope{Key: "anonymous"}); err != nil {
		t.Fatalf("prime: %v", err)
	}
	store.now = func() time.Time { return time.Now().Add(time.Minute) }

	// A burst of stale reads must serve the old value and queue one refresh, not
	// one per request.
	for i := 0; i < 5; i++ {
		payload, err := service.Payload(context.Background(), "k", Scope{Key: "anonymous"})
		if err != nil || payload != `{"models":[]}` {
			t.Fatalf("stale read=%q err=%v", payload, err)
		}
	}
	deadline := time.Now().Add(2 * time.Second)
	for atomic.LoadInt32(&calls) < 2 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	// Give any duplicate jobs a chance to run so the assertion is meaningful.
	time.Sleep(150 * time.Millisecond)
	if got := atomic.LoadInt32(&calls); got != 2 {
		t.Fatalf("expected exactly one refresh, upstream calls=%d", got)
	}
}

func TestPayloadDoesNotCacheFailures(t *testing.T) {
	store := testStore(t)
	var calls int32
	service := NewService(store, func(context.Context, Scope) (string, error) {
		atomic.AddInt32(&calls, 1)
		return "", context.DeadlineExceeded
	})
	for i := 0; i < 2; i++ {
		if _, err := service.Payload(context.Background(), "k", Scope{Key: "anonymous"}); err == nil {
			t.Fatal("expected an error")
		}
	}
	if calls != 2 {
		t.Fatalf("a failed refresh must not be cached: calls=%d", calls)
	}
}

func TestPayloadKeepsScopesIsolated(t *testing.T) {
	store := testStore(t)
	service := NewService(store, func(_ context.Context, scope Scope) (string, error) {
		return `{"scope":"` + scope.Key + `"}`, nil
	})
	anonymous, _ := service.Payload(context.Background(), "a", Scope{Key: "anonymous"})
	alice, _ := service.Payload(context.Background(), "b", Scope{Key: "user:alice"})
	if anonymous != `{"scope":"anonymous"}` || alice != `{"scope":"user:alice"}` {
		t.Fatalf("anonymous=%q alice=%q", anonymous, alice)
	}
}

func TestFreshPayloadCoalescesColdReadersAndRefusesExpiredFailure(t *testing.T) {
	store := testStore(t)
	var calls atomic.Int32
	entered := make(chan struct{})
	release := make(chan struct{})
	var fail atomic.Bool
	service := NewService(store, func(context.Context, Scope) (string, error) {
		if calls.Add(1) == 1 {
			close(entered)
			<-release
		}
		if fail.Load() {
			return "", context.DeadlineExceeded
		}
		return `{"models":[{"id":"ready"}]}`, nil
	})
	start := make(chan struct{})
	results := make(chan error, 12)
	for i := 0; i < 12; i++ {
		go func() {
			<-start
			_, err := service.FreshPayload(context.Background(), "same", Scope{Key: "user"})
			results <- err
		}()
	}
	close(start)
	<-entered
	close(release)
	for i := 0; i < 12; i++ {
		if err := <-results; err != nil {
			t.Fatal(err)
		}
	}
	if calls.Load() != 1 {
		t.Fatalf("cold reads probed %d times", calls.Load())
	}
	store.now = func() time.Time { return time.Now().Add(time.Minute) }
	fail.Store(true)
	if _, err := service.FreshPayload(context.Background(), "same", Scope{Key: "user"}); err == nil {
		t.Fatal("expired snapshot authorized after refresh failure")
	}
}
