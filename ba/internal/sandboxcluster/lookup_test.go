package sandboxcluster

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestSharedLookupSurvivesCancelledCallerAndCacheChurn(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	var calls atomic.Int64
	control := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		once.Do(func() { close(started) })
		<-release
		_ = json.NewEncoder(w).Encode(Route{NodeID: "a", Generation: 1, GRPCEndpoint: "a:19090", PanelEndpoint: "http://a:9092", PublishHost: "a", ServiceToken: "node-a"})
	}))
	t.Cleanup(control.Close)
	var done sync.Once
	unlock := func() { done.Do(func() { close(release) }) }
	t.Cleanup(unlock)
	t.Setenv("BLADE_SANDBOX_CLUSTER_URL", control.URL)
	t.Setenv("BLADE_OS_SERVICE_TOKEN", "os-token")
	first, cancel := context.WithCancel(context.Background())
	defer cancel()
	abandoned := make(chan error, 1)
	go func() { _, err := Resolve(first, "overlap-owner"); abandoned <- err }()
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("control lookup never began")
	}
	cancel()
	if err := <-abandoned; !errors.Is(err, context.Canceled) {
		t.Fatalf("caller cancellation lost: %v", err)
	}
	type outcome struct {
		route Route
		err   error
	}
	result := make(chan outcome, 1)
	go func() { route, err := Resolve(context.Background(), "overlap-owner"); result <- outcome{route, err} }()
	// Eviction/TTL do not own active lookup lifetime or allow a second producer.
	for i := 0; i < 5000; i++ {
		cache.put(fmt.Sprintf("cache-churn-%d", i), Route{NodeID: "other"}, time.Now())
	}
	cache.get("expired-cache-query", time.Now().Add(3*time.Second))
	unlock()
	actual := <-result
	if actual.err != nil || actual.route.NodeID != "a" || calls.Load() != 1 {
		t.Fatalf("shared request lost: %+v calls=%d", actual, calls.Load())
	}
}
