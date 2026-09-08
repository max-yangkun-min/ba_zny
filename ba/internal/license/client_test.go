package license

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func jwtExp(exp any) string {
	return "e30." + base64.RawURLEncoding.EncodeToString([]byte(fmt.Sprintf(`{"exp":%v}`, exp))) + ".sig"
}
func TestLicenseCacheIsolationAndExpiry(t *testing.T) {
	var calls atomic.Int32
	response := `{"state":"valid","validate":true}`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Path != "/api/v1/license/validate" || r.Header.Get("Authorization") != "Bearer service-test" {
			t.Error("wrong license request")
		}
		fmt.Fprint(w, response)
	}))
	defer server.Close()
	c := New(server.URL, "service-test")
	defer c.Close()
	now := time.Unix(1800000000, 0)
	c.now = func() time.Time { return now }
	token := jwtExp(now.Add(10 * time.Second).Unix())
	if err := c.Require(context.Background(), token); err != nil {
		t.Fatal(err)
	}
	response = `{"state":"unknown","validate":false}`
	if err := c.Require(context.Background(), token); err != nil || calls.Load() != 1 {
		t.Fatal("cache miss", err, calls.Load())
	}
	if err := c.Require(context.Background(), "another-token"); !errors.Is(err, ErrDenied) {
		t.Fatal("cross-token grace", err)
	}
	now = now.Add(10 * time.Second)
	if err := c.Require(context.Background(), token); !errors.Is(err, ErrDenied) {
		t.Fatal("expired grace", err)
	}
	response = `{"state":"valid","validate":true}`
	if err := c.Require(context.Background(), "opaque"); err != nil {
		t.Fatal(err)
	}
	response = `{"state":"unknown","validate":false}`
	now = now.Add(cacheTTL)
	if err := c.Require(context.Background(), "opaque"); !errors.Is(err, ErrDenied) {
		t.Fatal("300 second grace exceeded", err)
	}
}

func TestDenialsNeverCached(t *testing.T) {
	for _, body := range []string{`{"state":"valid","validate":false}`, `{"state":"valid","validate":"true"}`, `{"state":"invalid","validate":true}`, `{"state":"unknown","validate":false}`, `{"state":5,"validate":true}`, `null`, `{}`, `invalid`, `{"state":"valid","validate":true} trailing`} {
		t.Run(body, func(t *testing.T) {
			var calls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls.Add(1); fmt.Fprint(w, body) }))
			defer server.Close()
			c := New(server.URL, "")
			defer c.Close()
			for i := 0; i < 2; i++ {
				if err := c.Require(context.Background(), "opaque"); !errors.Is(err, ErrDenied) {
					t.Fatal(err)
				}
			}
			if calls.Load() != 2 || len(c.cache) != 0 {
				t.Fatal("denial cached")
			}
		})
	}
}

func TestSingleflightWaiterCancellation(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	upstreamCanceled := make(chan struct{})
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			close(started)
		}
		select {
		case <-release:
			fmt.Fprint(w, `{"state":"valid","validate":true}`)
		case <-r.Context().Done():
			close(upstreamCanceled)
		}
	}))
	defer server.Close()
	c := New(server.URL, "")
	defer c.Close()
	ctx, cancel := context.WithCancel(context.Background())
	first := make(chan error, 1)
	second := make(chan error, 1)
	go func() { first <- c.Require(ctx, "first") }()
	<-started
	go func() { second <- c.Require(context.Background(), "second") }()
	waitFor(t, func() bool { c.mu.Lock(); defer c.mu.Unlock(); return c.active != nil && c.active.waiters == 2 })
	cancel()
	if err := <-first; !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	select {
	case <-upstreamCanceled:
		t.Fatal("one waiter canceled shared work")
	default:
	}
	close(release)
	if err := <-second; err != nil {
		t.Fatal(err)
	}
	if calls.Load() != 1 {
		t.Fatal("duplicate flight", calls.Load())
	}
}

func TestLastWaiterCancelsAndClose(t *testing.T) {
	started := make(chan struct{})
	canceled := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { close(started); <-r.Context().Done(); close(canceled) }))
	defer server.Close()
	c := New(server.URL, "")
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- c.Require(ctx, "one") }()
	<-started
	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	select {
	case <-canceled:
	case <-time.After(time.Second):
		t.Fatal("abandoned upstream still running")
	}
	c.Close()
	if err := c.Require(context.Background(), "one"); !errors.Is(err, ErrClosed) {
		t.Fatal(err)
	}
}
func TestCapacityAndCacheBound(t *testing.T) {
	c := New("", "")
	defer c.Close()
	c.mu.Lock()
	c.active = &flight{done: make(chan struct{}), waiters: maxWaiters, cancel: func() {}}
	c.mu.Unlock()
	if err := c.Require(context.Background(), "one"); !errors.Is(err, ErrBusy) {
		t.Fatal(err)
	}
	c.active = nil
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, `{"state":"valid","validate":true}`) }))
	defer server.Close()
	c.url = server.URL
	for i := 0; i < maxCache; i++ {
		var k [32]byte
		k[0] = byte(i)
		k[1] = byte(i >> 8)
		c.cache[k] = time.Now().Add(time.Minute)
	}
	if err := c.Require(context.Background(), "new token"); err != nil {
		t.Fatal(err)
	}
	if len(c.cache) != maxCache {
		t.Fatal(len(c.cache))
	}
}
func TestConfigurationAndRedirectFailClosed(t *testing.T) {
	t.Setenv("BLADE_SERVICE_OAUTH_URL", "")
	t.Setenv("BLADE_AGENT_LICENSE_SERVICE_TOKEN", "")
	c := New("", "")
	if err := c.Require(context.Background(), ""); !errors.Is(err, ErrDenied) {
		t.Fatal(err)
	}
	c.Close()
	var leaked atomic.Bool
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { leaked.Store(true) }))
	defer target.Close()
	source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, target.URL, http.StatusFound) }))
	defer source.Close()
	c = New(source.URL, "service-secret-fixture")
	defer c.Close()
	if err := c.Require(context.Background(), "opaque"); !errors.Is(err, ErrDenied) || leaked.Load() {
		t.Fatal("redirect followed", err)
	}
}
func TestExpiryIsOnlyCacheCap(t *testing.T) {
	for _, exp := range []string{"true", "null", `"123"`} {
		if _, ok := tokenExpiry(jwtExp(exp)); ok {
			t.Fatal(exp)
		}
	}
	for _, exp := range []string{"1", "1.5", "1e3", "-1"} {
		if _, ok := tokenExpiry(jwtExp(exp)); !ok {
			t.Fatal(exp)
		}
	}
}
func waitFor(t *testing.T, check func() bool) {
	t.Helper()
	deadline := time.Now().Add(time.Second)
	for !check() {
		if time.Now().After(deadline) {
			t.Fatal("condition timed out")
		}
		time.Sleep(time.Millisecond)
	}
}

// Each caller independently receives success, but cold concurrent identities
// share a live machine check, not another token's cached grace.
func TestConcurrentRequire(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, `{"state":"valid","validate":true}`) }))
	defer server.Close()
	c := New(server.URL, "")
	defer c.Close()
	var wg sync.WaitGroup
	for i := 0; i < 64; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			if err := c.Require(context.Background(), fmt.Sprint(i)); err != nil {
				t.Error(err)
			}
		}(i)
	}
	wg.Wait()
}

func TestCloseCancelsActiveWork(t *testing.T) {
	started := make(chan struct{})
	canceled := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { close(started); <-r.Context().Done(); close(canceled) }))
	defer server.Close()
	c := New(server.URL, "")
	done := make(chan error, 1)
	go func() { done <- c.Require(context.Background(), "one") }()
	<-started
	closed := make(chan struct{})
	go func() { c.Close(); c.Close(); close(closed) }()
	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("Close failed to cancel work")
	}
	if err := <-done; !errors.Is(err, ErrClosed) {
		t.Fatal(err)
	}
	select {
	case <-canceled:
	case <-time.After(time.Second):
		t.Fatal("upstream not canceled")
	}
}

// During an outage each request must retry, but small error responses should
// not force a fresh TCP connection for every license check.
func TestErrorResponseReusesConnection(t *testing.T) {
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusServiceUnavailable, http.StatusFound} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			var connections atomic.Int32
			server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(status)
				fmt.Fprint(w, `{"error":"license unavailable"}`)
			}))
			server.Config.ConnState = func(_ net.Conn, state http.ConnState) {
				if state == http.StateNew {
					connections.Add(1)
				}
			}
			server.Start()
			defer server.Close()
			c := New(server.URL, "")
			defer c.Close()
			for i := 0; i < 2; i++ {
				if err := c.Require(context.Background(), "opaque"); !errors.Is(err, ErrDenied) {
					t.Fatal(err)
				}
			}
			if got := connections.Load(); got != 1 {
				t.Fatalf("two small error responses used %d connections", got)
			}
		})
	}
}
