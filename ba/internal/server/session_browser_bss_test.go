package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

type browserBSSFixture struct {
	bsspb.UnimplementedFileServiceServer
	t           *testing.T
	mode        atomic.Int32
	lookupCalls atomic.Int32
	reads       atomic.Int32
}

func (b *browserBSSFixture) lookup(ctx context.Context, input *bsspb.EnsureRunningRequest) (*bsspb.EnsureRunningResponse, error) {
	b.lookupCalls.Add(1)
	md, _ := metadata.FromIncomingContext(ctx)
	if input.UserId != "verified-subject" || input.SandboxType != "default" || len(md.Get("authorization")) != 1 || md.Get("authorization")[0] != "Bearer node-a-secret" {
		b.t.Errorf("Lookup identity input=%v metadata=%v", input, md)
	}
	switch b.mode.Load() {
	case 1:
		return nil, status.Error(codes.NotFound, "missing")
	case 2:
		return &bsspb.EnsureRunningResponse{ContainerId: "existing", Status: "stopped"}, nil
	case 4:
		return nil, status.Error(codes.Unavailable, "unavailable")
	}
	// Unix socket sandboxes deliberately have no browserd host port.
	return &bsspb.EnsureRunningResponse{ContainerId: "container-a", Status: "running"}, nil
}
func (b *browserBSSFixture) ReadFile(input *bsspb.ReadFileRequest, stream grpc.ServerStreamingServer[bsspb.ReadFileChunk]) error {
	b.reads.Add(1)
	md, _ := metadata.FromIncomingContext(stream.Context())
	if input.ContainerId != "container-a" || input.Path != "/tmp/blade-browserd.token" || md.Get("authorization")[0] != "Bearer node-a-secret" {
		b.t.Errorf("token identity input=%v metadata=%v", input, md)
	}
	return stream.Send(&bsspb.ReadFileChunk{Data: []byte("browser-a\n")})
}
func startBrowserBSS(t *testing.T) *browserBSSFixture {
	t.Helper()
	fixture := &browserBSSFixture{t: t}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	grpcServer := grpc.NewServer()
	grpcServer.RegisterService(&grpc.ServiceDesc{ServiceName: "blade.sandbox.v1.LifecycleService", HandlerType: (*interface{})(nil), Methods: []grpc.MethodDesc{{MethodName: "Lookup", Handler: func(_ any, ctx context.Context, dec func(any) error, interceptor grpc.UnaryServerInterceptor) (any, error) {
		input := new(bsspb.EnsureRunningRequest)
		if err := dec(input); err != nil {
			return nil, err
		}
		call := func(ctx context.Context, req any) (any, error) {
			return fixture.lookup(ctx, req.(*bsspb.EnsureRunningRequest))
		}
		if interceptor == nil {
			return call(ctx, input)
		}
		return interceptor(ctx, input, &grpc.UnaryServerInfo{FullMethod: "/blade.sandbox.v1.LifecycleService/Lookup"}, call)
	}}}}, fixture)
	bsspb.RegisterFileServiceServer(grpcServer, fixture)
	go grpcServer.Serve(listener)
	t.Cleanup(grpcServer.Stop)
	t.Setenv("BLADE_SERVICE_SANDBOX_URL", listener.Addr().String())
	return fixture
}
func TestBrowserBSSUsesReadOnlyLookupAndSamePlacement(t *testing.T) {
	bss := startBrowserBSS(t)
	t.Setenv("BLADE_SANDBOX_CLUSTER_URL", "")
	t.Setenv("BLADE_SANDBOX_SERVICE_TOKEN", "node-a-secret")
	home := map[string]any{"title": "中文首页", "message": "等待中", "font_size": float64(48)}
	var forwarded atomic.Int32
	panel := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded.Add(1)
		if r.URL.Path != "/api/mirror/browser/verified-subject/health" || r.Header.Get("Authorization") != "Bearer node-a-secret" || r.Header.Get("X-Browserd-Token") != "browser-a" {
			t.Errorf("wrong prepared node %s %v", r.URL, r.Header)
		}
		encoded, err := base64.StdEncoding.DecodeString(r.Header.Get("X-Blade-Browser-Home"))
		if err != nil {
			t.Error(err)
		}
		var decoded map[string]any
		if json.Unmarshal(encoded, &decoded) != nil || decoded["title"] != home["title"] {
			t.Errorf("home %s", encoded)
		}
		fmt.Fprint(w, `{"data":{"alive":true}}`)
	}))
	defer panel.Close()
	t.Setenv("BLADE_SERVICE_SANDBOX_PANEL_URL", panel.URL)
	var placements atomic.Int32
	grpcTarget := os.Getenv("BLADE_SERVICE_SANDBOX_URL")
	control := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" && strings.Contains(r.URL.Path, "/browser-policy/") {
			fmt.Fprint(w, `{"enabled":true,"source":"sandbox","revision":"allowed"}`)
			return
		}
		placements.Add(1)
		if r.Header.Get("Authorization") != "Bearer os-secret" {
			t.Error("control credential")
		}
		_ = json.NewEncoder(w).Encode(sandboxcluster.Route{NodeID: "browser-node-a", Generation: 73, GRPCEndpoint: grpcTarget, PanelEndpoint: panel.URL, ServiceToken: "node-a-secret"})
	}))
	defer control.Close()
	t.Setenv("BLADE_SANDBOX_CLUSTER_URL", control.URL)
	t.Setenv("BLADE_OS_SERVICE_TOKEN", "os-secret")

	f := newBrowserFixture(t, func(http.ResponseWriter, *http.Request) { t.Error("wrong panel") })
	if _, err := f.db.Exec(`CREATE TABLE oauth_accounts(user_id TEXT,provider TEXT,provider_user_id TEXT);INSERT INTO oauth_accounts VALUES('alice','casdoor','verified-subject')`); err != nil {
		t.Fatal(err)
	}
	config := NewPublicConfigHandler(&fakePublicConfigAssets{config: bladeauth.PublicConfig{Values: map[string]any{"browser_home": home}}})
	configureSessionBrowser(f.handler, f.db, false, config, nil)
	f.handler.heal = func(context.Context, serverapi.Lookup) (serverapi.BrowserHealResult, error) {
		t.Error("read-only probe requested warmup")
		return serverapi.BrowserHealResult{}, nil
	}
	for i := 0; i < 2; i++ {
		if code, _, body := f.request(t, "GET", "/api/sessions/owned/browser/health?ensure=1", "owner", ""); code != 200 {
			t.Fatalf("healthy %d %s", code, body)
		}
	}
	if placements.Load() != 1 {
		t.Fatalf("unexpected placement resolutions: %d", placements.Load())
	}
	if bss.lookupCalls.Load() != 2 || bss.reads.Load() != 2 {
		t.Fatalf("RPCs Lookup=%d FileRead=%d", bss.lookupCalls.Load(), bss.reads.Load())
	}
	t.Logf("normal probes: requests=2, Lookup=%d, File.ReadFile=%d (no token cache)", bss.lookupCalls.Load(), bss.reads.Load())
	for _, tc := range []struct {
		mode   int32
		status int
	}{{1, 410}, {2, 410}, {4, 503}} {
		bss.mode.Store(tc.mode)
		if code, _, body := f.request(t, "GET", "/api/sessions/owned/browser/health", "owner", ""); code != tc.status {
			t.Fatalf("mode %d: %d %s", tc.mode, code, body)
		}
	}
	if bss.reads.Load() != 2 || forwarded.Load() != 2 {
		t.Fatalf("dormant probes read token or reached panel: reads=%d forwarded=%d", bss.reads.Load(), forwarded.Load())
	}
}
