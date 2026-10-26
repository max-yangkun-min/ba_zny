package sandboxmetrics

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync/atomic"
	"testing"
	"time"
)

func TestTelemetryRegistryUsesDirectControlTransport(t *testing.T) {
	var leaks atomic.Int64
	trap := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "Bearer os-test-token" {
			leaks.Add(1)
		}
		w.WriteHeader(502)
	}))
	defer trap.Close()
	t.Setenv("HTTP_PROXY", trap.URL)
	t.Setenv("HTTPS_PROXY", trap.URL)
	t.Setenv("NO_PROXY", "")
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer os-test-token" || r.URL.Path != "/api/v1/sandbox-cluster/telemetry-nodes" {
			t.Error("registry request changed")
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"nodes": []telemetryNode{{ID: "a", Endpoint: "a:19090", Token: "node-token"}}})
	}))
	defer origin.Close()
	parsed, _ := url.Parse(origin.URL)
	base := "http://telemetry-control.test:" + parsed.Port()
	raw := &http.Client{Transport: http.DefaultTransport.(*http.Transport).Clone(), Timeout: time.Second}
	request, _ := http.NewRequest(http.MethodGet, base+"/probe", nil)
	request.Header.Set("Authorization", "Bearer os-test-token")
	intercepted, err := raw.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	io.Copy(io.Discard, intercepted.Body)
	intercepted.Body.Close()
	raw.CloseIdleConnections()
	if intercepted.StatusCode != 502 || leaks.Load() != 1 {
		t.Fatal("negative proxy control was ineffective")
	}
	owned := discoveryClient.Transport.(*http.Transport).Clone()
	defer owned.CloseIdleConnections()
	owned.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		if address == net.JoinHostPort("telemetry-control.test", parsed.Port()) {
			address = parsed.Host
		}
		return (&net.Dialer{}).DialContext(ctx, network, address)
	}
	previous := discoveryClient
	discoveryClient = &http.Client{Transport: owned, Timeout: time.Second}
	t.Cleanup(func() { discoveryClient = previous })
	t.Setenv("BLADE_SANDBOX_CLUSTER_URL", base)
	t.Setenv("BLADE_OS_SERVICE_TOKEN", "os-test-token")
	nodes, err := telemetryNodes(context.Background())
	if err != nil || len(nodes) != 1 || nodes[0].ID != "a" || leaks.Load() != 1 {
		t.Fatalf("discovery used outbound proxy: nodes=%d leaks=%d err=%v", len(nodes), leaks.Load(), err)
	}
}
