package sandboxmetrics

import (
	"context"
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type testTelemetry struct {
	bsspb.UnimplementedTelemetryServiceServer
	token, id string
}

func (s testTelemetry) ListSandboxes(ctx context.Context, _ *bsspb.ListSandboxesRequest) (*bsspb.ListSandboxesResponse, error) {
	md, _ := metadata.FromIncomingContext(ctx)
	v := md.Get("authorization")
	if len(v) != 1 || v[0] != "Bearer "+s.token {
		return nil, status.Error(codes.Unauthenticated, "bad token")
	}
	return &bsspb.ListSandboxesResponse{Sandboxes: []*bsspb.SandboxSummary{{SandboxId: s.id, UserId: s.id}}}, nil
}
func TestClusterTelemetryAggregatesNodeCredentials(t *testing.T) {
	defer sandboxcluster.CloseConnections()
	nodes := []telemetryNode{}
	for _, id := range []string{"a", "b"} {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		server := grpc.NewServer()
		bsspb.RegisterTelemetryServiceServer(server, testTelemetry{token: "token-" + id, id: id})
		go server.Serve(l)
		t.Cleanup(server.Stop)
		nodes = append(nodes, telemetryNode{ID: id, Endpoint: l.Addr().String(), Token: "token-" + id})
	}
	registry := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/sandbox-cluster/telemetry-nodes" || r.Header.Get("Authorization") != "Bearer os-token" {
			w.WriteHeader(401)
			return
		}
		json.NewEncoder(w).Encode(map[string]any{"nodes": nodes})
	}))
	defer registry.Close()
	t.Setenv("BLADE_SANDBOX_CLUSTER_URL", registry.URL)
	t.Setenv("BLADE_OS_SERVICE_TOKEN", "os-token")
	client, err := NewBSS()
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	items, err := client.Collect(context.Background())
	if err != nil || len(items) != 2 || items[0].ID != "a" || items[1].ID != "b" {
		t.Fatalf("items=%v err=%v", items, err)
	}
	nodes[1].Token = "wrong-secret"
	items, err = client.Collect(context.Background())
	if err == nil || len(items) != 0 || strings.Contains(err.Error(), "wrong-secret") {
		t.Fatalf("partial/credential leak: %v %v", items, err)
	}
	t.Setenv("BLADE_OS_SERVICE_TOKEN", "wrong")
	if _, err = client.Collect(context.Background()); err == nil {
		t.Fatal("registry auth failure ignored")
	}
}
