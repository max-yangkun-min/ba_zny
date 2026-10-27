package execution

import (
	"context"
	"errors"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

func TestSandboxPreparationRetriesFailureAndCachesOnlySuccess(t *testing.T) {
	environment := newSandboxServiceEnvironment(serverapi.SandboxServiceSpec{})
	calls := 0
	environment.prepare = func(context.Context) (serverapi.PreparedSandbox, error) {
		calls++
		if calls == 1 {
			return serverapi.PreparedSandbox{}, errors.New("assets unavailable")
		}
		return serverapi.PreparedSandbox{ContainerID: "sandbox-1", Spec: serverapi.SandboxServiceSpec{UserID: "user"}, Route: sandboxcluster.Route{GRPCEndpoint: "node-a:19090", ServiceToken: "node-token"}}, nil
	}
	if calls != 0 {
		t.Fatal("constructing execution started the sandbox")
	}
	if err := environment.EnsureRunning(context.Background()); err == nil {
		t.Fatal("preparation failure lost")
	}
	if environment.containerID != "" {
		t.Fatal("failed preparation was cached")
	}
	for i := 0; i < 2; i++ {
		if err := environment.EnsureRunning(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if calls != 2 || environment.containerID != "sandbox-1" {
		t.Fatalf("preparation calls=%d id=%s", calls, environment.containerID)
	}
}

func TestPreparationRejectsContainerWithoutActualNodeBinding(t *testing.T) {
	environment := newSandboxServiceEnvironment(serverapi.SandboxServiceSpec{})
	environment.prepare = func(context.Context) (serverapi.PreparedSandbox, error) {
		return serverapi.PreparedSandbox{ContainerID: "container-on-unknown-node"}, nil
	}
	if err := environment.EnsureRunning(context.Background()); err == nil {
		t.Fatal("container without an actual node binding was accepted")
	}
	if environment.containerID != "" || environment.target != "" {
		t.Fatal("incomplete preparation was cached")
	}
}

// The normal runner receives a prepared binding from BA, not cluster-wide secrets.
func TestPreparedSandboxStatUsesNodeCredentialsWithoutRunnerSecrets(t *testing.T) {
	for _, mode := range []string{"absent", "stale"} {
		t.Run(mode, func(t *testing.T) {
			t.Setenv("BLADE_SANDBOX_SERVICE_TOKEN", "")
			t.Setenv("BLADE_SANDBOX_CLUSTER_URL", "")
			t.Setenv("BLADE_OS_SERVICE_TOKEN", "")
			t.Setenv("BLADE_SERVICE_SANDBOX_URL", "")
			if mode == "stale" {
				t.Setenv("BLADE_SANDBOX_SERVICE_TOKEN", "unrelated-node-token")
				t.Setenv("BLADE_SANDBOX_CLUSTER_URL", "http://127.0.0.1:1")
			}
			listener, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			server := grpc.NewServer()
			bsspb.RegisterFileServiceServer(server, preparedStatService{})
			go server.Serve(listener)
			t.Cleanup(server.Stop)
			t.Cleanup(sandboxcluster.CloseConnections)
			environment := newSandboxServiceEnvironment(serverapi.SandboxServiceSpec{})
			environment.prepare = func(context.Context) (serverapi.PreparedSandbox, error) {
				return serverapi.PreparedSandbox{
					ContainerID: "prepared-container",
					Spec:        serverapi.SandboxServiceSpec{UserID: "prepared-user"},
					Route:       sandboxcluster.Route{GRPCEndpoint: listener.Addr().String(), ServiceToken: "prepared-node-token"},
				}, nil
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			info, err := environment.Stat(ctx, "/root/probe")
			if err != nil || !info.Exists || info.Size != 42 {
				t.Fatalf("prepared BSS Stat = %+v, err=%v", info, err)
			}
		})
	}
}

type preparedStatService struct {
	bsspb.UnimplementedFileServiceServer
}

func (preparedStatService) Stat(ctx context.Context, request *bsspb.StatRequest) (*bsspb.StatResponse, error) {
	md, _ := metadata.FromIncomingContext(ctx)
	if request.GetContainerId() != "prepared-container" || request.GetPath() != "/root/probe" || strings.Join(md.Get("authorization"), "") != "Bearer prepared-node-token" {
		return nil, status.Error(codes.PermissionDenied, "wrong prepared binding")
	}
	return &bsspb.StatResponse{Exists: true, SizeBytes: 42}, nil
}
