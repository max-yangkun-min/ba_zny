package serverapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func newLimitServer(t *testing.T, calls *atomic.Int32, limit int) (*Client, func()) {
	t.Helper()
	key := make([]byte, 32)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Path != "/api/internal/runner/session-limit" {
			t.Errorf("unexpected path %s", r.URL.Path)
		}
		json.NewEncoder(w).Encode(map[string]int{"limit": limit})
	}))
	// NewGateway is what the runner actually builds: it points baseURL at the
	// Python query prefix, so the limit call must not use it.
	client, err := NewGateway(server.URL, key)
	if err != nil {
		t.Fatal(err)
	}
	return client, server.Close
}

// Admission happens at every run start, so a second lookup inside the TTL must
// not reach the server again.
func TestSessionLimitCachesPerUser(t *testing.T) {
	var calls atomic.Int32
	client, closeServer := newLimitServer(t, &calls, 7)
	defer closeServer()

	for i := 0; i < 3; i++ {
		limit, err := client.SessionLimit(context.Background(), "alice")
		if err != nil || limit != 7 {
			t.Fatalf("got %d, %v", limit, err)
		}
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("lookups hit the server %d times, want 1", got)
	}
	// A different user owns a different entry.
	if _, err := client.SessionLimit(context.Background(), "bob"); err != nil {
		t.Fatal(err)
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("distinct users shared an entry: %d calls", got)
	}
}

// A copied Client is what the plugin and worker paths build; it must keep
// sharing the cache instead of racing on its own map.
func TestSessionLimitCacheSurvivesClientCopy(t *testing.T) {
	var calls atomic.Int32
	client, closeServer := newLimitServer(t, &calls, 5)
	defer closeServer()
	copyOfClient := *client

	if _, err := copyOfClient.SessionLimit(context.Background(), "alice"); err != nil {
		t.Fatal(err)
	}
	if _, err := client.SessionLimit(context.Background(), "alice"); err != nil {
		t.Fatal(err)
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("copied client missed the cache: %d calls", got)
	}
}

func TestSessionLimitEmptyUserSkipsLookup(t *testing.T) {
	var calls atomic.Int32
	client, closeServer := newLimitServer(t, &calls, 9)
	defer closeServer()
	limit, err := client.SessionLimit(context.Background(), "")
	if err != nil || limit != 0 {
		t.Fatalf("got %d, %v", limit, err)
	}
	if calls.Load() != 0 {
		t.Fatal("empty user must not query the server")
	}
}

// A failed lookup must not be cached as zero, otherwise one transient error
// would pin the session at the start-up limit for a whole TTL.
func TestSessionLimitDoesNotCacheFailures(t *testing.T) {
	key := make([]byte, 32)
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		http.Error(w, "unavailable", http.StatusServiceUnavailable)
	}))
	defer server.Close()
	client, err := NewGateway(server.URL, key)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if _, err := client.SessionLimit(context.Background(), "alice"); err == nil {
			t.Fatal("expected an error")
		}
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("failure was cached: %d calls", got)
	}
}

// A runner serves every user it admits for the whole process lifetime, so the
// cache must not keep an entry per user ever seen.
func TestSessionLimitEvictsExpiredUsers(t *testing.T) {
	limits := &sessionLimits{}
	limits.mu.Lock()
	limits.items = map[string]cachedLimit{
		"stale-a": {value: 1, expires: time.Now().Add(-time.Second)},
		"stale-b": {value: 2, expires: time.Now().Add(-time.Minute)},
		"live":    {value: 3, expires: time.Now().Add(time.Minute)},
	}
	limits.mu.Unlock()

	limits.store("fresh", 4)

	limits.mu.Lock()
	defer limits.mu.Unlock()
	if _, ok := limits.items["stale-a"]; ok {
		t.Error("expired entry kept")
	}
	if _, ok := limits.items["stale-b"]; ok {
		t.Error("expired entry kept")
	}
	if _, ok := limits.items["live"]; !ok {
		t.Error("live entry evicted")
	}
	if _, ok := limits.items["fresh"]; !ok {
		t.Error("new entry missing")
	}
}
