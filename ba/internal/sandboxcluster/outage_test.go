package sandboxcluster

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestControlOutageRetainsOnlyPreviouslyResolvedBinding(t *testing.T) {
	var status atomic.Int32
	status.Store(200)
	expected := Route{NodeID: "outage-node", Generation: 7, GRPCEndpoint: "node:19090", PanelEndpoint: "http://node:9092", ServiceToken: "node-runtime-credential"}
	control := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer route-service" {
			t.Error("missing ordinary service credential")
		}
		if code := int(status.Load()); code != 200 {
			w.WriteHeader(code)
			return
		}
		_ = json.NewEncoder(w).Encode(expected)
	}))
	defer control.Close()
	t.Setenv("BLADE_SANDBOX_CLUSTER_URL", control.URL)
	t.Setenv("BLADE_OS_SERVICE_TOKEN", "route-service")
	user := t.Name()
	first, err := Resolve(context.Background(), user)
	if err != nil || first != expected {
		t.Fatal(first, err)
	}
	// Only advance cache freshness; a route TTL is not a node grant deadline.
	cache.put(user, first, time.Now().Add(-3*time.Second))
	status.Store(503)
	actual, err := Resolve(context.Background(), user)
	if err != nil || actual != first {
		t.Fatalf("lost original binding during control outage: %+v %v", actual, err)
	}
	if _, fresh := cache.get(user, time.Now()); fresh {
		t.Fatal("outage silently renewed route freshness")
	}
	if _, err := Resolve(context.Background(), user+"-unknown"); err == nil {
		t.Fatal("unknown user acquired an invented placement")
	}
	for _, code := range []int{400, 401, 403, 404, 409, 429} {
		status.Store(int32(code))
		if _, err := Resolve(context.Background(), user); err == nil {
			t.Fatalf("authoritative HTTP %d hidden by stale route", code)
		}
	}
	status.Store(200)
	actual, err = Resolve(context.Background(), user)
	if err != nil || actual != first {
		t.Fatal(actual, err)
	}
}

func TestTransportLossAndCancelledWaiterDoNotChangePlacement(t *testing.T) {
	control := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(Route{NodeID: "transport-node", Generation: 3, GRPCEndpoint: "node:19090", PanelEndpoint: "http://node:9092", ServiceToken: "node-token"})
	}))
	t.Setenv("BLADE_SANDBOX_CLUSTER_URL", control.URL)
	t.Setenv("BLADE_OS_SERVICE_TOKEN", "route-service")
	user := t.Name()
	first, err := Resolve(context.Background(), user)
	if err != nil {
		control.Close()
		t.Fatal(err)
	}
	cache.put(user, first, time.Now().Add(-3*time.Second))
	control.Close()
	actual, err := Resolve(context.Background(), user)
	if err != nil || actual != first {
		t.Fatal("transport loss changed placement", actual, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := Resolve(ctx, user); err == nil {
		t.Fatal("cancelled caller was served from fallback")
	}
}

func TestRetainedGenerationRejectsLateReplyAfterFreshnessExpiry(t *testing.T) {
	c := newRouteCache(2)
	now := time.Now()
	newer := Route{NodeID: "new", Generation: 8, ServiceToken: "new-token"}
	c.put("owner", newer, now)
	if actual := c.put("owner", Route{NodeID: "old", Generation: 7}, now.Add(time.Hour)); actual != newer {
		t.Fatal("freshness expiry lost generation ordering")
	}
}
